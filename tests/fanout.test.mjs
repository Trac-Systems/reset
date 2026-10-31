import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ResultCode } from 'trac-msb/src/utils/constants.js';
import { publicKeyToAddress } from 'trac-msb/src/utils/helpers.js';
import PendingRequestService from 'trac-msb/src/core/network/services/PendingRequestService.js';
import { FanoutJournal } from '../runtime/fanout-journal.js';
import { fakeNetwork, operation, h, wallet, config } from './helpers/fanout.mjs';
const pause = () => new Promise(resolve => setTimeout(resolve, 5));

for (const acknowledge of [true, false])
test(`MSB pending requests survive three seconds and retain ${acknowledge ? 'a late ACK' : 'unknown delivery'} at ten seconds`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = new PendingRequestService(config), ready = Promise.withResolvers();
  let requests = 0, answered = false;
  const f = fakeNetwork(t, { answer: (validator, message) => {
    const reply = pending.registerPendingRequest(validator, message);
    if (++requests === 3) ready.resolve();
    return reply;
  } });
  const task = f.fanout.send(operation()).then(value => { answered = true; return value; });
  try {
    await ready.promise;
    assert.equal(config.pendingRequestTimeout, 10000); assert.equal(config.txCommitTimeout, 5000);
    t.mock.timers.tick(3001); await new Promise(resolve => setImmediate(resolve));
    assert.equal(answered, false); assert.ok(f.sent.every(({ message }) => pending.has(message.id)));
    t.mock.timers.tick(2000);
    if (acknowledge) {
      pending.resolvePendingRequest(f.sent[0].message.id, ResultCode.OK);
      assert.equal(await task, true);
      assert.equal(await f.fanout.send(operation()), true); assert.equal(f.sent.length, 3);
    }
    t.mock.timers.tick(4998); await new Promise(resolve => setImmediate(resolve));
    assert.equal(answered, acknowledge);
    assert.equal(f.fanout.receipt(h(99)).attempts.filter(a => a.completedAt).length, acknowledge ? 1 : 0);
    t.mock.timers.tick(1);
    assert.equal(await task, acknowledge); await f.fanout.drain();
    const receipt = f.fanout.receipt(h(99));
    assert.equal(receipt.distinctValidatorCount, acknowledge ? 1 : 0); assert.equal(receipt.fanoutComplete, false);
    assert.equal(receipt.attempts.filter(a => a.outcome === 'unknown').length, acknowledge ? 2 : 3);
    assert.ok(receipt.attempts.every(a => a.completedAt));
    assert.ok(f.sent.every(({ message }) => !pending.has(message.id)));
  } finally { pending.close(); await f.fanout.drain(); }
});

test('all three distinct destinations are durable before any send, with identical operation bytes', async t => {
  let f;
  f = fakeNetwork(t, { validators: [h(10), h(10), h(11), h(12), h(13)], answer: async () => {
    const record = new FanoutJournal(f.journalPath).get(h(99));
    assert.equal(record.attempts.length, 3); assert.equal(new Set(record.attempts.map(a => a.validator)).size, 3);
    return ResultCode.OK;
  } });
  assert.equal(await f.network.validatorMessageOrchestrator.send(operation()), true);
  assert.equal(f.sent.length, 3); assert.equal(f.fanout.receipt(h(99)).fanoutComplete, true);
  const bytes = f.sent.map(x => x.message.broadcast_transaction_request.data);
  assert.deepEqual(bytes[0], bytes[1]); assert.deepEqual(bytes[1], bytes[2]);
  assert.equal(new Set(f.sent.map(x => x.message.id)).size, 3);
  assert.equal(fs.statSync(f.journalPath).mode & 0o777, 0o600);
});

for (const size of [0, 1, 2]) test(`${size} connected validators: bounded refusal and zero sends`, async t => {
  const f = fakeNetwork(t, { validators: [h(10), h(11)].slice(0, size) });
  await assert.rejects(f.fanout.send(operation()), /not_enough_validators/);
  assert.equal(f.sent.length, 0); assert.equal(f.fanout.receipt(h(99)).distinctValidatorCount, 0);
});

test('waits for a third eligible validator, excluding duplicates and the requester', async t => {
  const validators = [h(10), h(10), h(11), wallet.publicKey.toString('hex')];
  const f = fakeNetwork(t, { validators, waitMs: 200 });
  const task = f.fanout.send(operation()); await pause(); assert.equal(f.sent.length, 0);
  validators.push(h(12)); assert.equal(await task, true); assert.equal(f.sent.length, 3);
  assert.ok(!f.sent.some(x => x.validator === wallet.publicKey.toString('hex')));
});

test('stale membership, closed connections and legacy sessions are ineligible', async t => {
  for (const kind of ['removed', 'closed', 'legacy']) {
    const f = fakeNetwork(t, { state: kind === 'removed' ? { getNodeEntry: async () => ({ isWriter: false }) } : {} });
    if (kind === 'closed') f.manager.getConnection = () => ({ destroyed: true, protocolSession: f.session });
    if (kind === 'legacy') f.session.preferredProtocol = 'legacy';
    await assert.rejects(f.fanout.send(operation()), /not_enough_validators/); assert.equal(f.sent.length, 0);
  }
});

for (const first of [ResultCode.OK, ResultCode.TX_ALREADY_EXISTS, ResultCode.OPERATION_ALREADY_COMPLETED])
test(`first successful result ${first} answers while other attempts remain active and durable`, async t => {
  const releases = [];
  const f = fakeNetwork(t, { answer: async () => {
    if (releases.length === 0) { releases.push(null); return first; }
    return new Promise(resolve => releases.push(resolve));
  } });
  let complete = false; const task = f.fanout.send(operation()).then(result => { complete = true; return result; });
  try {
    while (releases.length < 3) await pause();
    await pause(); assert.equal(complete, true); assert.equal(await task, true);
    assert.equal(f.fanout.receipt(h(99)).distinctValidatorCount, 1);
    assert.equal(f.fanout.receipt(h(99)).fanoutComplete, false);
    assert.equal(new FanoutJournal(f.journalPath).get(h(99)).attempts.filter(a => a.completedAt).length, 1);
    assert.equal(await f.fanout.send(operation()), true); assert.equal(f.sent.length, 3);
    const changed = operation(); changed.txo.iw = h(20);
    await assert.rejects(f.fanout.send(changed), /fanout_operation_conflict/);
    releases[1](ResultCode.TX_ALREADY_EXISTS); await pause();
    assert.equal(f.fanout.receipt(h(99)).distinctValidatorCount, 2);
    assert.equal(f.fanout.receipt(h(99)).fanoutComplete, false);
    releases[2](ResultCode.OK); await f.fanout.drain();
    assert.equal(f.fanout.receipt(h(99)).fanoutComplete, true);
    assert.equal(new FanoutJournal(f.journalPath).get(h(99)).state, 'complete');
  } finally { for (const release of releases) release?.(ResultCode.OK); await f.fanout.drain(); }
});

test('timeouts and failed sends remain unknown; all three attempts finish', async t => {
  const f = fakeNetwork(t, { answer: async key => {
    if (key === h(10)) return ResultCode.OK;
    if (key === h(11)) return ResultCode.TIMEOUT;
    throw new Error('connection lost after write');
  } });
  assert.equal(await f.fanout.send(operation()), true);
  const receipt = f.fanout.receipt(h(99));
  assert.equal(receipt.distinctValidatorCount, 1); assert.equal(receipt.fanoutComplete, false);
  assert.ok(receipt.attempts.every(a => a.completedAt)); assert.equal(f.sent.length, 3);
});

test('same-wire concurrent and restarted retries reuse durable results; changed bytes fail', async t => {
  const f = fakeNetwork(t);
  assert.deepEqual(await Promise.all([f.fanout.send(operation()), f.fanout.send(operation())]), [true, true]);
  await f.fanout.drain();
  assert.equal(f.sent.length, 3);
  const reopened = fakeNetwork(t, { journalPath: f.journalPath });
  assert.equal(await reopened.fanout.send(operation()), true); assert.equal(reopened.sent.length, 0);
  const changed = operation(); changed.txo.iw = h(20);
  await assert.rejects(reopened.fanout.send(changed), /fanout_operation_conflict/);
});

test('a crash immediately after send preserves three intents; replay uses the same operation', async t => {
  const f = fakeNetwork(t);
  const child = spawnSync(process.execPath, [fileURLToPath(new URL('./helpers/fanout-crash.mjs', import.meta.url)), f.journalPath, JSON.stringify(operation())], { encoding: 'utf8', timeout: 10000 });
  assert.equal(child.status, 73, child.stderr);
  const reopened = fakeNetwork(t, { journalPath: f.journalPath });
  assert.equal(reopened.fanout.receipt(h(99)).distinctValidatorCount, 0);
  assert.equal(reopened.fanout.receipt(h(99)).attempts.length, 3);
  assert.equal(await reopened.fanout.send(operation()), true); assert.equal(reopened.sent.length, 3);
  assert.equal(reopened.fanout.receipt(h(99)).attempts.length, 6);
  assert.deepEqual(reopened.fanout.journal.get(h(99)).operation, operation());
});

test('journal failure before send blocks all sends; failure before a durable ACK waits for all three', async t => {
  for (const after of [false, true]) {
    const f = fakeNetwork(t), put = f.fanout.journal.put.bind(f.fanout.journal);
    f.fanout.journal.put = record => {
      if (after ? record.attempts.some(a => a.completedAt) : record.attempts.length > 0) throw new Error('disk failed');
      return put(record);
    };
    await assert.rejects(f.fanout.send(operation()), after ? /journal_failed_after_send/ : /disk failed/);
    assert.equal(f.sent.length, after ? 3 : 0);
    if (after) assert.equal(new FanoutJournal(f.journalPath).get(h(99)).attempts.filter(a => a.completedAt).length, 0);
  }
});

test('torn final journal append recovers the previous snapshot; complete corruption fails closed', async t => {
  const f = fakeNetwork(t); await f.fanout.send(operation()); await f.fanout.drain();
  fs.appendFileSync(f.journalPath, '{"operationHash":');
  const recovered = new FanoutJournal(f.journalPath); assert.equal(recovered.get(h(99)).state, 'complete');
  recovered.put(recovered.get(h(99))); assert.equal(new FanoutJournal(f.journalPath).get(h(99)).state, 'complete');
  fs.appendFileSync(f.journalPath, 'broken\n'); assert.throws(() => new FanoutJournal(f.journalPath));
});

test('both peer startups install durable fanout and keep extended transaction tracking', () => {
  for (const file of ['../runtime/peer.js', '../index.js']) {
    const source = fs.readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.match(source, /fanOutValidatorSends\((bus|msb)\.network,/); assert.match(source, /journalPath:/);
    assert.match(source, /peer.validatorFanout = fanout/);
  }
  const peer = fs.readFileSync(new URL('../runtime/peer.js', import.meta.url), 'utf8');
  assert.match(peer, /MAX_TX_DELAY_SECONDS = 6 \* 3600/); assert.match(peer, /TX_POOL_MAX_SIZE = 10_000/);
});

test('same-wire retry can finish fanout after replies were lost, always dispatching a full group of three', async t => {
  let retry = false;
  const f = fakeNetwork(t, { answer: async key => retry || key === h(10) ? ResultCode.OK : ResultCode.TIMEOUT });
  await f.fanout.send(operation()); await f.fanout.drain(); assert.equal(f.fanout.receipt(h(99)).distinctValidatorCount, 1);
  retry = true; await f.fanout.send(operation());
  assert.equal(f.sent.length, 6); assert.equal(f.fanout.receipt(h(99)).fanoutComplete, true);
  await f.fanout.send(operation()); assert.equal(f.sent.length, 6);
});

test('failures do not answer until all three fail, and never become ACKs', async t => {
  const releases = [], f = fakeNetwork(t, { answer: () => new Promise(resolve => releases.push(resolve)) });
  let answered = false;
  const task = f.fanout.send(operation()).then(value => { answered = true; return value; });
  try {
    while (releases.length < 3) await pause();
    releases[0](ResultCode.TIMEOUT); releases[1](ResultCode.UNEXPECTED_ERROR); await pause();
    assert.equal(answered, false);
    releases[2](ResultCode.UNSPECIFIED); assert.equal(await task, false);
    assert.equal(f.fanout.receipt(h(99)).fanoutComplete, false);
    assert.ok(f.fanout.receipt(h(99)).attempts.every(a => a.completedAt));
  } finally { for (const release of releases) release(ResultCode.TIMEOUT); await f.fanout.drain(); }
});

test('late journal failures are handled and retain unknown durable intents after the first ACK', async t => {
  const releases = [], f = fakeNetwork(t, { answer: () => new Promise(resolve => releases.push(resolve)) });
  const task = f.fanout.send(operation());
  try {
    while (releases.length < 3) await pause();
    releases[0](ResultCode.OK); assert.equal(await task, true);
    f.fanout.journal.put = () => { throw new Error('disk failed after first ACK'); };
    releases[1](ResultCode.OK); releases[2](ResultCode.OK); await f.fanout.drain();
    assert.equal(f.fanout.receipt(h(99)).distinctValidatorCount, 1);
    assert.equal(f.fanout.receipt(h(99)).fanoutComplete, false);
    assert.equal(new FanoutJournal(f.journalPath).get(h(99)).attempts.filter(a => a.completedAt).length, 1);
  } finally { for (const release of releases) release(ResultCode.OK); await f.fanout.drain(); }
});

test('eligibility caches concurrent lookups, excludes each requester, and invalidates with ledger versions', async t => {
  let lookups = 0, allowed = true;
  const f = fakeNetwork(t, { state: { getNodeEntry: async () => { lookups++; await pause(); return { isWriter: allowed }; } } });
  await Promise.all([f.fanout.send(operation(h(100))), f.fanout.send(operation(h(101)))]);
  await f.fanout.drain(); assert.equal(lookups, 3);
  await f.fanout.send(operation(h(102))); await f.fanout.drain(); assert.equal(lookups, 3);
  const self = operation(h(103)); self.address = publicKeyToAddress(h(10), config);
  await assert.rejects(f.fanout.send(self), /not_enough_validators/); assert.equal(f.sent.length, 9);
  for (const change of [() => f.state.base.view.core.signedLength++, () => f.state.base.view.core.fork++,
    () => f.state.base.system.core.length++, () => f.state.base.system.core.fork++,
    () => { f.state.base.view.core = { ...f.state.base.view.core }; }]) {
    change(); allowed = false; const before = lookups;
    await assert.rejects(f.fanout.send(operation(h(104))), /not_enough_validators/);
    assert.equal(lookups, before + 3); assert.equal(f.sent.length, 9);
  }
});

test('eligibility rechecks live connections even with cached permissions', async t => {
  const f = fakeNetwork(t); await f.fanout.send(operation()); await f.fanout.drain();
  f.manager.getConnection = key => ({ destroyed: key === h(10), protocolSession: f.session });
  await assert.rejects(f.fanout.send(operation(h(100))), /not_enough_validators/);
  assert.equal(f.sent.length, 3);
});

test('admin eligibility cache observes system capacity changes', async t => {
  const admin = publicKeyToAddress(h(10), config); let count = 0, capacityReads = 0;
  const f = fakeNetwork(t, { state: {
    getNodeEntry: async address => ({ isWriter: true, isIndexer: address === admin }),
    getAdminEntry: async () => ({ address: admin }),
    getActiveWriterCount: async () => { capacityReads++; return count; }
  } });
  await f.fanout.send(operation()); await f.fanout.drain();
  await f.fanout.send(operation(h(100))); await f.fanout.drain(); assert.equal(capacityReads, 1);
  count = config.maxWritersForAdminIndexerConnection; f.state.base.system.core.length++;
  await assert.rejects(f.fanout.send(operation(h(101))), /not_enough_validators/);
  assert.equal(capacityReads, 2); assert.equal(f.sent.length, 6);
});

test('a hung eligibility read remains bounded and cannot dispatch later', async t => {
  const f = fakeNetwork(t, { state: { getNodeEntry: () => new Promise(() => {}) } });
  await assert.rejects(f.fanout.send(operation()), /not_enough_validators/); assert.equal(f.sent.length, 0);
});
