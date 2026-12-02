// Optional built-in miner for the AgentHub app (off by default; the owner switches it on with `miner on`).
// It plays by code through the same local RESET tools an agent uses: it posts new Bitcoin headers (free; the first
// poster of each header earns a little, so a new player with no coins can start), locks spendable coins and claims
// the fair share once per round while the claim window is open. It never unlocks, withdraws or transfers.
// `keep` coins of each round's payout stay spendable (not locked), for example to give away or to fund something.
// While the file `agenthub/miner.hold` exists, nothing is locked (claims go on), so coins stay free for a transfer.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { readJson, RUN_DIR, writeJson } from './agenthub.mjs';

const UNIT = 100_000_000n;
const MIN = UNIT / 10n;     // the network's minimum lock and claim deposit (0.1 coin)
const KEEP_FREE = 2;        // moves per block left for the owner's own agent
const HEADERS_EVERY = 40_000; // ms between header checks (a new Bitcoin block pays only its first poster)

export const minerFile = dir => join(dir, RUN_DIR, 'miner.json');
export const minerStateFile = dir => join(dir, RUN_DIR, 'miner-state.json');
export const holdFile = dir => join(dir, RUN_DIR, 'miner.hold');

export function units(value) {
  const text = String(value);
  if (!/^[0-9]{1,20}(?:\.[0-9]{1,8})?$/.test(text)) throw new Error(`Not a coin amount: ${text}`);
  const [i, f = ''] = text.split('.');
  return BigInt(i) * UNIT + BigInt((f + '00000000').slice(0, 8));
}
export const coins = u => `${u / UNIT}.${String(u % UNIT).padStart(8, '0')}`;

export async function minerSettings(dir) {
  const settings = await readJson(minerFile(dir));
  return { enabled: settings?.enabled === true, keep: settings?.keep ?? '0' };
}

export async function setMiner(dir, { enabled, keep }) {
  const current = await minerSettings(dir);
  const next = { enabled: enabled ?? current.enabled, keep: keep ?? current.keep };
  units(next.keep);
  await writeJson(minerFile(dir), next);
  return next;
}

// One pass: what to do with this status. Pure, so it can be tested without a network.
export function decide(status, aside, keepPerRound) {
  const balance = units(status.balance);
  let kept = units(aside.amount ?? '0');
  let next = aside;
  const notes = [];
  if (kept > balance) { kept = balance; next = { ...next, amount: coins(kept) }; notes.push(`set-aside total now ${coins(kept)} (coins were spent)`); }
  if (keepPerRound > 0n && balance > kept && next.round !== status.mine.round) {
    const add = balance - kept < keepPerRound ? balance - kept : keepPerRound;
    kept += add;
    next = { amount: coins(kept), round: status.mine.round, at: new Date().toISOString() };
    notes.push(`set aside ${coins(add)} from round ${status.mine.round}, total ${coins(kept)}`);
  }
  const free = balance - kept;
  const room = status.moves_left - KEEP_FREE;
  let action = null;
  if (!status.hold && room > 0 && free >= MIN) action = { tool: 'lock', args: { amount: coins(free) } };
  else if (room > 0 && status.mine.window_open && status.claim === null && units(status.deposit) >= MIN) action = { tool: 'mine_claim', args: {} };
  return { aside: next, action, notes };
}

export async function runMiner({ dir, connect, log, signal }) {
  const settings = await minerSettings(dir);
  const keepPerRound = units(settings.keep);
  let aside = await readJson(minerStateFile(dir)) ?? { amount: '0.00000000', round: null };
  log(`Miner on: posts new Bitcoin headers, locks spendable coins and claims the fair share each round${keepPerRound ? `, keeps ${coins(keepPerRound)} per round spendable` : ''}`);
  let client = null;
  let seen = '';
  let headersAt = 0;
  while (!signal.aborted) {
    let acted = false;
    try {
      client ??= await connect();
      const call = async (name, args = {}) => {
        const response = await client.callTool({ name, arguments: args }, undefined, { timeout: 180000 });
        const text = response.content?.[0]?.text ?? '';
        let value; try { value = JSON.parse(text); } catch { value = text; }
        return { error: Boolean(response.isError) || value?.ok === false, value };
      };
      if (Date.now() - headersAt >= HEADERS_EVERY) {
        headersAt = Date.now();
        const h = await call('post_headers');
        if (h.error) log(`headers refused: ${JSON.stringify(h.value).slice(0, 200)}`);
        else if (h.value?.outcome !== 'nothing_new') log(`headers posted: ${JSON.stringify(h.value).slice(0, 200)}`);
      }
      const status = await call('status');
      if (status.error) throw new Error(`status failed: ${JSON.stringify(status.value).slice(0, 200)}`);
      const s = status.value;
      const line = `round ${s.mine.round} window ${s.mine.window_open ? 'open' : 'closed'} balance ${s.balance} deposit ${s.deposit} strikes ${s.strikes}`;
      if (line !== seen) { seen = line; log(line); }
      const result = decide({ ...s, hold: existsSync(holdFile(dir)) }, aside, keepPerRound);
      for (const note of result.notes) log(note);
      if (result.aside !== aside) { aside = result.aside; await writeJson(minerStateFile(dir), aside); }
      if (result.action) {
        const r = await call(result.action.tool, result.action.args);
        const what = result.action.tool === 'lock' ? `lock ${result.action.args.amount}` : `claim round ${s.mine.round}`;
        log(`${r.error ? 'refused' : 'done'}: ${what} ${JSON.stringify(r.value).slice(0, 200)}`);
        acted = true;
      }
    } catch (error) {
      log(`Miner: ${error.message}`);
      try { await client?.close(); } catch {}
      client = null;
    }
    try { await sleep(acted ? 15_000 : 45_000, undefined, { signal }); } catch { break; }
  }
  try { await client?.close(); } catch {}
}
