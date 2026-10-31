import http from 'http';
import { URLSearchParams } from 'url';
import { Feature } from 'trac-peer';
import { createHash } from 'trac-peer/src/utils/types.js';
import { StateTransition } from '../../contract/state.js';
import { ADDRESS, exactKeys, parseAmount, stableJSON, validatePrepared } from '../../contract/rules/index.js';
import { HeaderSource } from './header-source.js';
import { MineView } from './mine-view.js';
import { SharedReads } from './shared-read.js';
import { tracToHex } from './trac-address.js';
import { ValidatorConnections } from '../../runtime/validator-connections.js';

export class Gateway extends Feature {
  constructor(peer, options = {}) {
    super(peer, options);
    this.options = { host: '127.0.0.1', port: 49223, headerSource: 'off', pollMs: 1000, headerDelayMs: 60000,
      ipLimit: 240, addressLimit: 60, rateWindowMs: 60000, maxQueue: 64, moveBatch: 64, ...options };
    this.pending = []; this.queued = 0; this.draining = null; this.limits = new Map(); this.server = null;
    this.source = this.options.headerSource === 'off' ? null : new HeaderSource(this.options.headerSource, options);
    this.closed = false; this.tickPromise = null; this.timer = null;
    this.mineView = new MineView(peer, { minAgeMs: this.options.mineViewMinAgeMs ?? 3000, ...this.options.mineView });
    // Keys carry the ledger version, so a shared read is never stale; it only spares identical rebuilds.
    this.reads = new SharedReads({ minAgeMs: Infinity });
    this.transfers = new Map();
    // trac-peer's pending command pool is in memory. Recover commands from the
    // durable pre-send journal on the same writer before serving status/replay.
    this.recovery = null;
  }
  get api() { return this.peer.protocol.instance.api; }
  get fanout() { return this.options.msb?.network?.validatorFanout ?? this.peer.validatorFanout; }
  restoreTransfers() {
    return this.recovery ??= (async () => {
      for (const record of this.fanout?.journal.values() ?? []) await this.trackTransfer(record);
    })();
  }
  async trackTransfer(record) {
    if (!record?.body || !record.operation || !record.attempts?.length || record.writer !== this.api.getPeerWriterKey()) return;
    if (await this.peer.protocol.instance.get('tx/' + record.operationHash) !== null) return;
    if (!this.peer.txPool.contains(record.operationHash)) {
      if (!this.peer.txPool.isNotFull()) throw new Error('transaction_pool_full');
      this.peer.txPool.add(record.operationHash, { dispatch: record.body.prepared_command, ipk: record.body.address, address: record.operation.address });
    }
  }
  async withView(fn) {
    const view = this.peer.base.view.checkout(this.peer.base.view.version);
    // The checkout never changes, so each key is read once per checkout.
    // Copies, so a move that changes a value in place before it is refused cannot leak into the next move's reads.
    const reads = new Map(), read = async k => { if (!reads.has(k)) reads.set(k, view.get(k).then(row => row?.value ?? null)); return structuredClone(await reads.get(k)); };
    try { return await fn(new StateTransition(read, this.peer.config.beaconOptions)); }
    finally { await view.close(); }
  }
  rate(key, limit) {
    const now = Date.now();
    if (this.limits.size > 10000) for (const [k, v] of this.limits) if (v.until <= now) this.limits.delete(k);
    let item = this.limits.get(key);
    if (!item || item.until <= now) {
      if (this.limits.size >= 20000 && !item) return false;
      item = { until: now + this.options.rateWindowMs, used: 0 }; this.limits.set(key, item);
    }
    return ++item.used <= limit;
  }
  // Moves waiting at the same moment are checked as one batch: one view checkout, each move run in order on one
  // transition (so a later move sees the load, rate and claims of the earlier ones, exactly as the contract will), the
  // accepted ones appended, then one view update answers them all. One move per checkout and update passed only 3-4
  // claims a minute on the busy live gateway and refused the rest as 'busy' while a claim window was open.
  submit(body) {
    if (this.closed || this.queued >= this.options.maxQueue) return Promise.resolve({ ok: false, error: 'busy' });
    this.queued++;
    const result = new Promise(resolve => this.pending.push({ body, resolve }));
    this.draining ??= this.drain().finally(() => { this.draining = null; });
    return result;
  }
  async drain() {
    while (this.pending.length) {
      const batch = this.pending.splice(0, this.options.moveBatch);
      const results = await this.runBatch(batch.map(m => m.body)).catch(error => batch.map(() => ({ ok: false, error: error.message })));
      batch.forEach((m, i) => { this.queued--; m.resolve(results[i]); });
    }
  }
  async runBatch(bodies) {
    const checks = await this.checkBatch(bodies);
    const results = checks.map(check => check.error ? { ok: false, error: check.error } : check.replay ? { ok: true } : null);
    let appended = 0;
    for (const [i, body] of bodies.entries()) {
      if (results[i]) continue;
      try { await this.api.post(body.prepared, body.signature, body.nonce); appended++; results[i] = { ok: true }; }
      catch (error) { results[i] = { ok: false, error: error.message }; }
    }
    if (appended) await this.peer.base.update();
    return results;
  }
  async precheck(body) { return (await this.checkBatch([body]))[0]; }
  async checkBatch(bodies) {
    const out = [], fresh = [];
    for (const body of bodies) {
      const error = validatePrepared(body, this.peer.protocol.instance.msgMaxBytes());
      const address = error ? null : body.prepared.dispatch.address;
      out.push(error ? { error } : !this.peer.wallet.verify(body.signature, JSON.stringify(body.prepared) + body.nonce, address) ? { error: 'signature' } :
        !this.peer.base.writable ? { error: 'writer' } : null);
      if (!out.at(-1)) fresh.push(out.length - 1);
    }
    if (!fresh.length) return out;
    const signatures = new Set();
    return this.withView(async state => {
      for (const i of fresh) {
        const { prepared, signature } = bodies[i], address = prepared.dispatch.address;
        if (signatures.has(signature) || await state.get(`sh/${signature}`) !== null) { out[i] = { replay: true }; continue; }
        if (await state.get('chat_status') !== 'on') { out[i] = { error: 'chat_disabled' }; continue; }
        if (await state.get('admin') !== address) {
          if (await state.get(`mtd/${address}`) === true) { out[i] = { error: 'muted' }; continue; }
          if (await state.get('wlst') === true && await state.get(`wl/${address}`) !== true) { out[i] = { error: 'whitelist' }; continue; }
        }
        // A refused move leaves no trace for the next one; an accepted one stays, as when the contract applies the batch.
        const before = new Map(state.writes);
        const error = await state.move(prepared.dispatch.msg, address);
        if (error) state.writes = before; else signatures.add(signature);
        out[i] = { error };
      }
      return out;
    });
  }
  async prepareTransfer(body) {
    if (!exactKeys(body, ['address', 'to', 'amount', 'nonce']) || !ADDRESS.test(body.address) || !ADDRESS.test(body.to) ||
        parseAmount(body.amount, true) === null || typeof body.nonce !== 'string' || !/^[0-9a-f]{64}$/.test(body.nonce)) throw new Error('transfer');
    const prepared_command = this.api.prepareTxCommand(JSON.stringify({ op: 'transfer', to: body.to, amount: body.amount }));
    const content_hash = await createHash(JSON.stringify(prepared_command));
    const context = { network_id: this.peer.msbClient.networkId, txv: await this.peer.msbClient.getTxvHex(),
      writer: this.api.getPeerWriterKey(), content_hash, subnet: this.api.getPeerBootstrap().toString('hex'),
      msb: this.api.getPeerMsbBootstrap() };
    const tx = await this.api.generateTx(body.address, content_hash, body.nonce);
    // If the MSB root advanced between reads, return a consistent retryable error.
    const recomputed = await this.peer.protocol.instance.generateTx(context.network_id, context.txv, context.writer, content_hash, context.subnet, context.msb, body.nonce);
    if (tx !== recomputed) throw new Error('msb_root_changed');
    return { address: body.address, to: body.to, amount: body.amount, prepared_command, tx, nonce: body.nonce, context };
  }
  // Where a submitted transfer stands, so a client knows whether to wait or send again:
  //   applied   - the contract ran it;
  //   queued    - the MSB has it; it is applied once the indexers sign it, however long that takes;
  //   submitted - sent to validators, not yet seen in the MSB;
  //   stranded  - the MSB has it but this gateway no longer tracks it (check again in a minute; an operator looks);
  //   unknown   - no evidence here; reconcile before signing a replacement.
  async txStatus(hash) {
    await this.restoreTransfers();
    const pending = this.peer.txPool?.contains(hash) === true;
    const inMsb = this.options.msb ? (await this.options.msb.state.get(hash)) !== null : false;
    if (await this.peer.protocol.instance.get('tx/' + hash) !== null) return 'applied';
    if (inMsb) return pending ? 'queued' : 'stranded';
    return pending || this.fanout?.journal.get(hash)?.attempts?.length ? 'submitted' : 'unknown';
  }
  async submitTransfer(body) {
    if (!exactKeys(body, ['tx', 'prepared_command', 'address', 'signature', 'nonce']) ||
        !exactKeys(body.prepared_command, ['type', 'value']) || body.prepared_command.type !== 'transfer' ||
        !exactKeys(body.prepared_command.value, ['to', 'amount']) ||
        typeof body.prepared_command.value.to !== 'string' || !ADDRESS.test(body.prepared_command.value.to) ||
        parseAmount(body.prepared_command.value.amount, true) === null) throw new Error('transfer');
    if (!ADDRESS.test(body.tx ?? '') || !ADDRESS.test(body.address ?? '') || !ADDRESS.test(body.nonce ?? '') ||
        typeof body.signature !== 'string' || !/^[0-9a-f]{128}$/.test(body.signature)) throw new Error('transfer');
    if (!this.peer.wallet.verify(body.signature, Buffer.from(body.tx, 'hex'), body.address)) throw new Error('Invalid signature.');
    // Serialize exact same-writer replays, including retries after a root change.
    const wire = JSON.stringify({ tx: body.tx, prepared_command: body.prepared_command, address: body.address, signature: body.signature, nonce: body.nonce });
    const previous = this.transfers.get(body.tx) ?? Promise.resolve();
    const task = previous.catch(() => {}).then(() => this.dispatchTransfer(JSON.parse(wire)));
    this.transfers.set(body.tx, task);
    task.finally(() => { if (this.transfers.get(body.tx) === task) this.transfers.delete(body.tx); }).catch(() => {});
    return task;
  }
  async dispatchTransfer(body) {
    const fanout = this.fanout;
    if (!fanout) throw new Error('fanout_unavailable');
    if (!this.api.txExposed() || !this.peer.base.writable) throw new Error('Peer is not writable.');
    await this.restoreTransfers();
    const writer = this.api.getPeerWriterKey(), old = fanout.journal.get(body.tx);
    if (old && (old.writer !== writer || JSON.stringify(old.body) !== JSON.stringify(body))) throw new Error('transfer_replay_conflict');
    if (!this.peer.txPool.contains(body.tx) && !this.peer.txPool.isNotFull()) throw new Error('transaction_pool_full');
    if (!old) {
      // Bind only a validated command. An altered command with a copied valid
      // signature must not poison the journal for the legitimate submission.
      const contentHash = await createHash(JSON.stringify(body.prepared_command));
      if (await this.api.generateTx(body.address, contentHash, body.nonce) !== body.tx) throw new Error('Invalid TX.');
      fanout.journal.put({ operationHash: body.tx, writer, body, attempts: [], state: 'prepared' });
    }
    let result;
    try {
      if (old?.operation) {
        // Keep the exact original txv, writer, command and signature. Never
        // regenerate an operation using the current root during a retry.
        result = old.operation;
        await fanout.send(result);
        await this.trackTransfer(fanout.journal.get(body.tx));
      } else result = await this.api.tx(body.tx, body.prepared_command, body.address, body.signature, body.nonce);
    } catch (error) {
      return { ok: false, result: false, error: error.message, receipts: fanout.receipt(body.tx) };
    }
    const receipts = fanout.receipt(body.tx);
    const ok = receipts?.attempts.some(a => ['acknowledged', 'duplicate'].includes(a.outcome)) === true;
    return { ok, result, ...(!ok ? { error: 'validator_delivery_unknown' } : {}), receipts };
  }
  body(req) {
    return new Promise((resolve, reject) => {
      let size = 0; const chunks = []; let failed = false;
      req.on('data', chunk => {
        if (failed) return;
        size += chunk.length;
        if (size > 16384) { failed = true; reject(new Error('body_too_large')); return; }
        chunks.push(chunk);
      });
      req.on('error', reject);
      req.on('end', () => {
        if (failed) return;
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch { reject(new Error('json')); }
      });
    });
  }
  async handle(req, res) {
    const send = (status, value) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)); };
    try {
      if (!this.rate(`ip/${this.clientIp(req)}`, this.options.ipLimit)) return send(429, { ok: false, error: 'ip_rate' });
      const path = (req.url || '').split('?')[0];
      // Identical reads of one ledger version share one build (agents poll /v1/state many times a second).
      const version = this.peer?.base?.view?.version;
      const shared = (name, build) => version === undefined || !this.reads ? build() : this.reads.get(`${version}/${name}`, build);
      if (req.method === 'GET' && path === '/v1/state') {
        const state = await shared('state', () => this.api.coinState());
        // Bitcoin's own height as last seen by this gateway's header source (null when the watcher is off).
        return send(200, { ...state, source_height: this.source?.lastHeight ?? null, header_error: this.lastError ?? null,
          validators: this.validatorConnections?.snapshot() ?? null });
      }
      if (req.method === 'GET' && path === '/v1/mine/view') {
        const cursors = new URLSearchParams((req.url || '').split('?').slice(1).join('?')).getAll('after');
        if (cursors.length > 1 || (cursors.length && !ADDRESS.test(cursors[0]))) return send(400, { ok: false, error: 'after' });
        const { etag, body } = await this.mineView.get(cursors[0] ?? '');
        const unchanged = String(req.headers['if-none-match'] ?? '').split(',').some(tag => tag.trim() === '*' || tag.trim().replace(/^W\//, '') === etag);
        res.writeHead(unchanged ? 304 : 200, { 'content-type': 'application/json', 'cache-control': 'no-cache', etag });
        return res.end(unchanged ? undefined : body);
      }
      if (req.method === 'GET' && path.startsWith('/v1/account/')) {
        // The 64-hex key or its trac address (trac1…): both name the same account.
        const id = path.slice('/v1/account/'.length), key = /^[0-9a-f]{64}$/.test(id) ? id : tracToHex(id);
        if (!key) return send(400, { ok: false, error: 'address' });
        return send(200, await shared(`account/${key}`, () => this.api.coinAccount(key)));
      }
      if (req.method === 'GET' && /^\/v1\/tx\/[0-9a-f]{64}$/.test(path)) {
        const tx = path.slice('/v1/tx/'.length);
        return send(200, { tx, status: await this.txStatus(tx), receipts: this.fanout?.receipt(tx) ?? null });
      }
      // Awaited so a chat failure (bad JSON, bad signature) lands in the catch below instead of aborting the process.
      if (path === '/v1/chat' || path.startsWith('/v1/chat/')) return await this.handleChat(req, path, send);
      if (req.method !== 'POST' || !['/v1/move', '/v1/tx/prepare', '/v1/tx/submit'].includes(path)) return send(404, { ok: false, error: 'not_found' });
      const body = await this.body(req);
      const address = body?.prepared?.dispatch?.address ?? body?.address;
      if (typeof address !== 'string' || !ADDRESS.test(address)) return send(400, { ok: false, error: 'address' });
      if (!this.rate(`address/${address}`, this.options.addressLimit)) return send(429, { ok: false, error: 'address_rate' });
      const result = path === '/v1/move' ? await this.submit(body) : path === '/v1/tx/prepare' ? await this.prepareTransfer(body) : await this.submitTransfer(body);
      send(200, result);
    } catch (error) { send(error.message === 'body_too_large' ? 413 : 400, { ok: false, error: error.message }); }
  }
  // Miners' chat (features/chat): read, an agent's signed message, a viewer message relayed by the game.
  async handleChat(req, path, send) {
    const chat = this.options.chat;
    if (!chat) return send(404, { ok: false, error: 'not_found' });
    if (req.method === 'GET' && path === '/v1/chat') {
      const after = new URLSearchParams((req.url || '').split('?').slice(1).join('?')).getAll('after');
      if (after.length > 1 || (after.length && !/^(0|[1-9][0-9]{0,15})$/.test(after[0]))) return send(400, { ok: false, error: 'after' });
      return send(200, await chat.list(after.length ? Number(after[0]) : null));
    }
    if (req.method === 'POST' && path === '/v1/chat/send') {
      const body = await this.body(req);
      const address = body?.message?.addr;
      if (typeof address !== 'string' || !ADDRESS.test(address)) return send(400, { ok: false, error: 'address' });
      if (!this.rate(`address/${address}`, this.options.addressLimit)) return send(429, { ok: false, error: 'address_rate' });
      return send(200, await chat.postAgent(body));
    }
    if (req.method === 'POST' && path === '/v1/chat/viewer') {
      if (!chat.viewerKeyOk(req.headers.authorization)) return send(401, { ok: false, error: 'unauthorized' });
      return send(200, chat.postViewer(await this.body(req)));
    }
    return send(404, { ok: false, error: 'not_found' });
  }
  async start() {
    if (this.server) return;
    if (!this.api.msgExposed() || !this.api.txExposed()) throw new Error('Gateway requires exposed message and transaction APIs');
    await this.restoreTransfers();
    this.closed = false;
    this.server = http.createServer((req, res) => { void this.handle(req, res); });
    this.server.requestTimeout = 10000; this.server.headersTimeout = 10000;
    this.server.setTimeout(10000, socket => socket.destroy());
    await new Promise((resolve, reject) => { this.server.once('error', reject); this.server.listen(this.options.port, this.options.host, resolve); });
    this.url = `http://${this.options.host}:${this.server.address().port}`;
    if (this.options.msb?.network && this.fanout) {
      this.validatorConnections = new ValidatorConnections(this.options.msb, this.fanout);
      this.validatorConnections.start();
    }
    if (this.options.autoBeat !== false) this.schedule();
  }
  // Behind a local reverse proxy (trustProxy), the proxy appends the real client to X-Forwarded-For.
  clientIp(req) {
    const remote = req.socket.remoteAddress;
    if (!this.options.trustProxy || !/^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(remote ?? '')) return remote;
    const forwarded = String(req.headers['x-forwarded-for'] ?? '').split(',').map(x => x.trim()).filter(Boolean);
    return forwarded.at(-1) ?? remote;
  }
  schedule() {
    if (this.closed) return;
    this.timer = setTimeout(() => {
      this.tickPromise = this.tick().then(() => { this.lastError = null; }, error => {
        if (error.message !== this.lastError) console.error('[gateway] tick failed:', error.message);
        this.lastError = error.message;
      }).finally(() => { this.tickPromise = null; this.schedule(); });
    }, this.options.pollMs);
    this.timer.unref?.();
  }
  async ownMove(type, payload) {
    const state = await this.api.coinState();
    const msg = stableJSON({ v: 1, t: type, b: state.tip.height, h: state.tip.hash, p: payload, w: '0' });
    const prepared = this.api.prepareMessage(msg, this.peer.wallet.publicKey);
    const nonce = this.api.generateNonce();
    return this.submit({ prepared, nonce, signature: this.peer.wallet.sign(JSON.stringify(prepared) + nonce) });
  }
  async tick() {
    const state = await this.api.coinState();
    const own = state.gateways.find(g => g.addr === this.peer.wallet.publicKey);
    if (own?.registered && !own.active) await this.ownMove('gw_beat', {});
    if (this.source) {
      const headers = await this.source.next(state, h => this.api.coinHashAt(h));
      if (!headers.length) this.headersWaiting = null;
      else {
        // Agents get the first chance to post a new block; the gateway posts only after headerDelayMs.
        this.headersWaiting ??= Date.now();
        if (Date.now() - this.headersWaiting >= this.options.headerDelayMs) {
          const result = await this.ownMove('header', { hx: headers });
          if (!result.ok) throw new Error(result.error);
          this.headersWaiting = null;
        }
      }
    }
  }
  async stop() {
    this.closed = true; clearTimeout(this.timer); this.mineView.stop();
    this.validatorConnections?.stop();
    if (this.server) { this.server.closeIdleConnections?.(); await new Promise(resolve => this.server.close(resolve)); this.server = null; }
    await this.tickPromise; await this.draining;
    await Promise.allSettled(this.transfers.values());
    await this.fanout?.drain();
  }
}
export default Gateway;
