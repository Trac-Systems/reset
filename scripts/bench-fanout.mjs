// Local-only latency regression against the live first-success implementation.
// Run separately from the suites so devnet CPU/I/O contention does not distort
// the millisecond comparison. No sockets are opened; HTTP handlers run in-process.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import MessageOrchestrator from 'trac-msb/src/core/network/services/MessageOrchestrator.js';
import { ResultCode } from 'trac-msb/src/utils/constants.js';
import Gateway from '../features/gateway/index.js';
import { fakeNetwork, operation, h, wallet, config } from '../tests/helpers/fanout.mjs';

const source = execFileSync('git', ['show', '42304f0:runtime/fanout.js'], {
  cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8'
});
const { fanOutValidatorSends: legacyFanout } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const stats = values => {
  const sorted = [...values].sort((a, b) => a - b);
  return Object.fromEntries([['p50', 0.5], ['p95', 0.95], ['max', 1]].map(([name, p]) =>
    [name, Number(sorted[Math.ceil(sorted.length * p) - 1].toFixed(3))]));
};
const count = 100, validators = [h(10), h(11), h(12)], delays = [20, 200, 3000];
const cleanup = [], pending = [], appends = [], measurements = { live: [], current: [] };
let measuring = false, sample, lookups = 0;
const answer = validator => {
  const task = sleep(delays[validators.indexOf(validator)]).then(() => ResultCode.OK);
  pending.push(task); return task;
};
const current = fakeNetwork({ after: fn => cleanup.push(fn) }, { validators, answer, waitMs: 5000, pollMs: 1000,
  state: { getNodeEntry: async () => { lookups++; await sleep(8); return { isWriter: true }; } } });
const put = current.fanout.journal.put.bind(current.fanout.journal);
current.fanout.journal.put = record => {
  const started = performance.now();
  try { return put(record); }
  finally {
    const elapsed = performance.now() - started;
    if (measuring) appends.push(elapsed);
    if (sample && record.operationHash === sample.tx) {
      sample.journalMs += elapsed;
      if (record.state === 'sending' && record.attempts.every(a => !a.completedAt)) sample.intentMs = elapsed;
    }
  }
};
const connected = current.manager.connectedValidators;
current.manager.connectedValidators = () => {
  if (sample) sample.selectionAt ??= performance.now();
  return connected();
};
const send = current.manager.sendSingleMessage;
current.manager.sendSingleMessage = (...args) => {
  if (sample) sample.dispatchAt ??= performance.now();
  return send(...args);
};
const manager = { connectedValidators: () => validators, pickRandomValidator: pool => pool[0], pickRandomConnectedValidator: () => validators[0],
  getConnection: () => ({ protocolSession: { preferredProtocol: 'v1', supportedProtocols: { V1: 'v1', LEGACY: 'legacy' } } }),
  sendSingleMessage: (_message, validator) => answer(validator), incrementSentCount() {}, getSentCount: () => 0,
  remove() { throw new Error('unexpected validator rotation'); } };
const orchestrator = new MessageOrchestrator(manager, {}, config); orchestrator.setWallet(wallet);
legacyFanout({ validatorConnectionManager: manager, validatorMessageOrchestrator: orchestrator });
function gateway(broadcast) {
  const peer = { base: { update: async () => {} }, protocol: { instance: { api: { post: prepared => broadcast(prepared.operation) } } } };
  const gateway = new Gateway(peer, { autoBeat: false, ipLimit: 10000, addressLimit: 10000 });
  gateway.checkBatch = async bodies => bodies.map(() => ({ error: null }));
  gateway.body = async req => req.body;
  return gateway;
}
const gateways = { live: gateway(op => orchestrator.send(op)), current: gateway(op => current.fanout.send(op)) };
async function move(kind, tx) {
  const began = performance.now();
  let status, reply;
  await gateways[kind].handle({ method: 'POST', url: '/v1/move', socket: { remoteAddress: '127.0.0.1' },
    body: { prepared: { dispatch: { address: h(88) }, operation: operation(tx) } } },
  { writeHead: value => { status = value; }, end: text => { reply = JSON.parse(text); } });
  const elapsed = performance.now() - began;
  assert.equal(status, 200); assert.deepEqual(reply, { ok: true }); return elapsed;
}
// The pinned orchestrator logs each local fake destination; keep the benchmark
// output to measurements. No production transports or remote endpoints are used.
const log = console.log; console.log = () => {};
try {
  const cold = await move('current', h(1000));
  await move('live', h(1001));
  measuring = true;
  for (let i = 0; i < count; i++) {
    // Alternate order to avoid favoring one path as the background load grows.
    for (const kind of i % 2 ? ['current', 'live'] : ['live', 'current']) {
      const tx = h(2000 + i * 2 + (kind === 'current' ? 1 : 0));
      sample = kind === 'current' ? { tx, journalMs: 0, intentMs: 0 } : null;
      const elapsed = await move(kind, tx);
      measurements[kind].push({ elapsed, ...(sample ? {
        eligibilityMs: sample.dispatchAt - sample.selectionAt - sample.intentMs, journalMs: sample.journalMs
      } : {}) });
      sample = null;
    }
  }
  await current.fanout.drain(); await Promise.all(pending);
  for (const row of current.fanout.journal.values()) {
    assert.equal(current.fanout.receipt(row.operationHash).fanoutComplete, true);
    assert.equal(row.attempts.length, 3);
  }
  const report = { node: process.version, movesPerPath: count, validatorDelaysMs: delays,
    live42304f0Ms: stats(measurements.live.map(x => x.elapsed)), firstAckMs: stats(measurements.current.map(x => x.elapsed)),
    eligibilityMsExcludingIntentAppend: stats(measurements.current.map(x => x.eligibilityMs)),
    preAnswerJournalMs: stats(measurements.current.map(x => x.journalMs)), journalAppendMs: stats(appends),
    journalAppendSamples: appends.length, coldMoveWith8msEligibilityReadMs: Number(cold.toFixed(3)),
    eligibilityLookups: lookups, eligibilityPollIntervalMs: 1000 };
  log(JSON.stringify(report, null, 2));
  for (const p of ['p50', 'p95']) {
    assert.ok(report.firstAckMs[p] <= report.live42304f0Ms[p] + 5, `${p} must stay within 5ms of live's fastest-validator path`);
    assert.ok(report.firstAckMs[p] < 50, `${p} must not wait for the 200/3000ms validators`);
  }
  assert.ok(report.eligibilityMsExcludingIntentAppend.p95 < 5, 'connected eligibility must not sleep');
  assert.equal(lookups, 3, 'unchanged ledger membership must reuse its per-validator lookups');
} finally {
  console.log = log;
  await current.fanout.drain(); await Promise.allSettled(pending);
  for (const g of Object.values(gateways)) await g.stop();
  for (const close of cleanup) await close();
}
