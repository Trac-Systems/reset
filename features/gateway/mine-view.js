import { StateTransition } from '../../contract/state.js';

const PAGE_ROWS = 400, PAGE_BYTES = 56 * 1024, CACHE_PAGES = 32;
const amount = value => {
  const n = Number(value ?? 0);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('mine_amount');
  return n;
};

// Reads one ledger version into a picture: the page header plus every miner row, sorted by address.
async function picture(view, beaconOptions) {
  const state = new StateTransition(async key => (await view.get(key))?.value ?? null, beaconOptions);
  const { tip, counted, mine } = await state.state();
  const last = mine.last_result, vein = mine.last_vein, params = mine.params;
  const header = { v: 1, tip, counted,
    round: { r: mine.r, start: mine.start, claim_end: mine.claim_end, end: mine.end, window_open: mine.window_open,
      claims: mine.claim_count, deposit: amount(mine.claim_deposit) },
    mine: { stock: amount(mine.S), capacity: amount(mine.C), vein: amount(mine.vein_buffer),
      armed: await state.get('mine/armed') === true, guideline: amount(mine.last_guideline),
      params: { mine_max_strikes: params.mine_max_strikes, mine_clean_rounds: params.mine_clean_rounds,
        mine_collapse_threshold_per_mille: params.mine_collapse_threshold_per_mille } },
    last: last ? { r: last.r, hash: last.hash, claims: last.claims, deposit: amount(last.deposit),
      guideline: amount(last.guideline), capacity: amount(last.capacity), collapse: last.collapse,
      paid: amount(last.paid), penalties: amount(last.penalties), stock: amount(last.stock) } : null,
    last_vein: vein ? { height: vein.height, hash: vein.hash, amount: amount(vein.amount) } : null };
  const miners = new Map();
  const row = address => {
    if (!miners.has(address)) miners.set(address, [address, 0, 0, 0, 0, 0, 0, 0, 0]);
    return miners.get(address);
  };
  for (const prefix of ['dep/', 'exit/', `mine/seen/${mine.r}/`]) {
    for await (const { key, value } of view.createReadStream({ gt: prefix, lt: prefix.slice(0, -1) + '0' })) {
      const address = key.slice(prefix.length);
      if (prefix === 'dep/') {
        const deposit = amount(value);
        if (deposit > 0) row(address)[1] = deposit;
      } else if (prefix === 'exit/') {
        const leaving = amount(value.reduce((sum, exit) => sum + BigInt(exit.amount), 0n));
        if (leaving > 0) row(address)[2] = leaving;
      } else row(address)[5] = 1;
    }
  }
  const rows = [...miners.keys()].sort().map(address => miners.get(address));
  for (const entry of rows) {
    const [status, settled] = await Promise.all([state.get(`mine/strikes/${entry[0]}`), state.get(`mine/result/${entry[0]}`)]);
    entry[3] = status?.strikes ?? 0; entry[4] = status?.clean ?? 0;
    entry[6] = settled?.r ?? 0; entry[7] = amount(settled?.amount); entry[8] = amount(settled?.penalty);
  }
  return { header, rows };
}

class Picture {
  constructor(version, at, { header, rows }) { this.version = version; this.at = at; this.header = header; this.rows = rows; this.pages = new Map(); }
  page(after) {
    if (this.pages.has(after)) {
      const cached = this.pages.get(after); this.pages.delete(after); this.pages.set(after, cached); return cached;
    }
    const result = { ...this.header, miners: [], total: this.rows.length, next: null };
    let start = 0, end = this.rows.length;
    while (start < end) { const mid = (start + end) >> 1; if (this.rows[mid][0] > after) end = mid; else start = mid + 1; }
    // Reserve the cursor's full length before adding rows.
    let bytes = Buffer.byteLength(JSON.stringify(result)) + 62;
    for (const entry of this.rows.slice(start, start + PAGE_ROWS)) {
      const size = Buffer.byteLength(JSON.stringify(entry)) + (result.miners.length ? 1 : 0);
      if (bytes + size > PAGE_BYTES) break;
      result.miners.push(entry); bytes += size;
    }
    if (start + result.miners.length < this.rows.length) result.next = result.miners.at(-1)[0];
    const page = { etag: `"mine-v1-${this.version}-${after || 'first'}"`, body: JSON.stringify(result) };
    this.pages.set(after, page);
    if (this.pages.size > CACHE_PAGES) this.pages.delete(this.pages.keys().next().value);
    return page;
  }
}

export class MineView {
  // Requests never wait for a build once a picture exists. A busy ledger moves with every applied claim, and building
  // the whole view while a viewer waited took 2-4 s at ~700 miners, past the 3 s limit of the Playbay room.
  // While someone asked within warmMs, a new picture is built in the background at most every minAgeMs. Every page is
  // cut from one picture, so a viewer walking the pages sees one ledger version. A new picture replaces the current
  // one only when no first page went out for quietMs (so a viewer is not caught between its pages), or after holdMs.
  // A first page after a long idle spell waits for a fresh picture instead of handing out an old one.
  constructor(peer, { minAgeMs = 3000, quietMs = 2500, holdMs = 10_000, warmMs = 60_000 } = {}) {
    this.peer = peer; Object.assign(this, { minAgeMs, quietMs, holdMs, warmMs });
    this.current = null; this.ready = null; this.building = null; this.asked = 0; this.firstAt = 0;
    this.timer = null; this.stopped = false;
  }
  async get(after = '') {
    const now = Date.now();
    this.asked = now;
    if (!after) this.publish(now);
    const stale = !after && this.current && now - this.current.at > this.warmMs && this.current.version !== this.peer.base.view.version;
    if (!this.current || stale) {
      try { await this.build(); } catch (error) { if (!this.current) throw error; }
      this.publish(Date.now(), true);
    }
    this.schedule();
    if (!after) this.firstAt = Date.now();
    return this.current.page(after);
  }
  // Moves a finished picture into service when no viewer is between pages (or it waited holdMs, or force).
  publish(now, force = false) {
    if (!this.ready) return;
    if (force || !this.current || now - this.firstAt >= this.quietMs || now - this.ready.readyAt >= this.holdMs) {
      this.current = this.ready; this.ready = null;
    }
  }
  build() {
    if (this.building) return this.building;
    const base = this.peer.base.view, version = base.version, at = Date.now();
    if ((this.ready ?? this.current)?.version === version) return Promise.resolve();
    const building = (async () => {
      const view = base.checkout(version);
      try {
        const next = new Picture(version, at, await picture(view, this.peer.config.beaconOptions));
        next.readyAt = Date.now(); this.ready = next;
      } finally { await view.close(); }
    })();
    this.building = building;
    const done = () => { if (this.building === building) this.building = null; };
    building.then(done, done);
    return building;
  }
  schedule() {
    if (this.timer || this.stopped) return;
    this.timer = setTimeout(() => this.tick(), this.minAgeMs);
    this.timer.unref?.();
  }
  tick() {
    this.timer = null;
    if (this.stopped || Date.now() - this.asked > this.warmMs) return;
    this.publish(Date.now());
    if (!this.building) this.build().then(() => this.publish(Date.now()), () => {});
    this.schedule();
  }
  stop() { this.stopped = true; clearTimeout(this.timer); this.timer = null; }
}
