import test from 'node:test';
import assert from 'node:assert/strict';
import { Wallet } from 'trac-peer';
import { ResultCode } from 'trac-msb/src/utils/constants.js';
import TransactionPool from 'trac-peer/src/transaction/transactionPool.js';
import CoinProtocol from '../contract/protocol.js';
import Gateway from '../features/gateway/index.js';
import { fakeNetwork, h, operation } from './helpers/fanout.mjs';

async function fixture(t, options) {
  const f = fakeNetwork(t, options), wallet = new Wallet(); await wallet.ready; await wallet.generateKeyPair();
  let root = h(2), validated = 0;
  const config = { apiTxExposed: true, txContentHash: 'utf8-strict', bootstrap: Buffer.from(h(6), 'hex'), txPoolMaxSize: 10000 };
  const peer = { config, wallet, writerLocalKey: h(3), validatorFanout: f.fanout, txPool: new TransactionPool(config),
    base: { writable: true, view: { get: async () => null } },
    msbClient: { networkId: 918, bootstrapHex: h(7), getTxvHex: async () => root,
      pubKeyHexToAddress: key => Wallet.encodeBech32m('trac', Buffer.from(key, 'hex')),
      validateTransaction: async () => { validated++; }, broadcastTransaction: op => f.fanout.send(op) } };
  peer.protocol = { instance: new CoinProtocol(peer, peer.base, config) };
  const gateway = new Gateway(peer, { autoBeat: false });
  const prepared = await gateway.prepareTransfer({ address: wallet.publicKey, to: h(55), amount: '10', nonce: h(4) });
  const body = { tx: prepared.tx, prepared_command: prepared.prepared_command, address: wallet.publicKey,
    signature: wallet.sign(Buffer.from(prepared.tx, 'hex')), nonce: prepared.nonce };
  return { ...f, peer, gateway, prepared, body, setRoot: value => { root = value; }, validated: () => validated };
}

test('gateway prepare/submit keeps existing payload and adds durable matching receipts', async t => {
  const f = await fixture(t);
  assert.deepEqual(Object.keys(f.prepared), ['address', 'to', 'amount', 'prepared_command', 'tx', 'nonce', 'context']);
  const result = await f.gateway.submitTransfer(f.body);
  assert.equal(result.ok, true); assert.equal(result.result.txo.tx, f.body.tx);
  assert.equal(result.receipts.operationHash, f.body.tx); assert.equal(result.receipts.writer, f.prepared.context.writer);
  assert.equal(result.receipts.distinctValidatorCount, 3); assert.equal(await f.gateway.txStatus(f.body.tx), 'submitted');
  assert.equal(f.validated(), 1); assert.equal(f.sent.length, 3);
  // The existing status fields are retained and the receipt is added.
  let status, reply;
  await f.gateway.handle({ method: 'GET', url: `/v1/tx/${f.body.tx}`, socket: { remoteAddress: '127.0.0.1' } },
    { writeHead: value => { status = value; }, end: text => { reply = JSON.parse(text); } });
  assert.equal(status, 200); assert.equal(reply.tx, f.body.tx); assert.equal(reply.status, 'submitted');
  assert.deepEqual(reply.receipts, result.receipts);
});

test('gateway refuses fewer than three and a same-wire retry succeeds once the third connects', async t => {
  const f = await fixture(t, { validators: [h(10), h(11)] });
  const result = await f.gateway.submitTransfer(f.body);
  assert.equal(result.ok, false); assert.equal(result.result, false); assert.equal(result.error, 'not_enough_validators');
  assert.equal(f.sent.length, 0); assert.equal(f.peer.txPool.contains(f.body.tx), false);
  f.validators.push(h(12)); f.setRoot(h(22));
  const replay = await f.gateway.submitTransfer(f.body);
  assert.equal(replay.ok, true); assert.equal(replay.result.txo.txv, f.prepared.context.txv);
  assert.equal(f.sent.length, 3); assert.equal(f.validated(), 1);
});

test('same-writer replay after root change and restart restores pending command without sending again', async t => {
  const f = await fixture(t); const first = await f.gateway.submitTransfer(f.body);
  f.setRoot(h(22));
  assert.deepEqual(await f.gateway.submitTransfer(f.body), first); assert.equal(f.sent.length, 3);
  const reopened = fakeNetwork(t, { journalPath: f.journalPath });
  f.peer.validatorFanout = reopened.fanout; f.peer.txPool = new TransactionPool(f.peer.config);
  const gateway = new Gateway(f.peer); await gateway.restoreTransfers();
  assert.equal(f.peer.txPool.contains(f.body.tx), true);
  assert.deepEqual(f.peer.txPool.get(f.body.tx).prepared.dispatch, f.body.prepared_command);
  assert.deepEqual(await gateway.submitTransfer(f.body), first); assert.equal(reopened.sent.length, 0);
});

test('gateway rejects changed command/signature/writer on replay and remains on the original operation', async t => {
  const f = await fixture(t); await f.gateway.submitTransfer(f.body);
  await assert.rejects(f.gateway.submitTransfer({ ...f.body, prepared_command: { type: 'transfer', value: { to: h(55), amount: '11' } } }), /transfer_replay_conflict/);
  await assert.rejects(f.gateway.submitTransfer({ ...f.body, signature: '00'.repeat(64) }), /Invalid signature/);
  f.peer.writerLocalKey = h(77);
  await assert.rejects(f.gateway.submitTransfer(f.body), /transfer_replay_conflict/);
  assert.equal(f.sent.length, 3);
});

test('gateway crash after delivery but before durable outcomes keeps tracking and replays exact bytes', async t => {
  const f = await fixture(t), put = f.fanout.journal.put.bind(f.fanout.journal);
  f.fanout.journal.put = record => { if (record.attempts.some(a => a.completedAt)) throw new Error('crash'); return put(record); };
  const result = await f.gateway.submitTransfer(f.body);
  assert.equal(result.ok, false); assert.equal(result.receipts.fanoutComplete, false); assert.equal(f.sent.length, 3);
  assert.equal(await f.gateway.txStatus(f.body.tx), 'submitted');
  const reopened = fakeNetwork(t, { journalPath: f.journalPath });
  f.peer.validatorFanout = reopened.fanout; f.peer.txPool = new TransactionPool(f.peer.config); f.setRoot(h(22));
  const gateway = new Gateway(f.peer); await gateway.restoreTransfers(); assert.equal(f.peer.txPool.contains(f.body.tx), true);
  const replay = await gateway.submitTransfer(f.body);
  assert.equal(replay.ok, true); assert.equal(replay.result.txo.txv, f.prepared.context.txv);
  assert.equal(reopened.sent.length, 3); assert.equal(replay.receipts.attempts.length, 6);
  assert.deepEqual(f.sent[0].message.broadcast_transaction_request.data, reopened.sent[0].message.broadcast_transaction_request.data);
});

test('an altered command cannot reserve the legitimate transaction hash before first submit', async t => {
  const f = await fixture(t);
  await assert.rejects(f.gateway.submitTransfer({ ...f.body, prepared_command: { type: 'transfer', value: { to: h(55), amount: '11' } } }), /Invalid TX/);
  assert.equal(f.fanout.journal.get(f.body.tx), null); assert.equal(f.sent.length, 0);
  assert.equal((await f.gateway.submitTransfer(f.body)).ok, true);
});

test('recovery does not requeue already applied commands', async t => {
  const f = await fixture(t); await f.gateway.submitTransfer(f.body);
  f.peer.txPool = new TransactionPool(f.peer.config);
  f.peer.base.view.get = async key => key === 'tx/' + f.body.tx ? { value: 1 } : null;
  const gateway = new Gateway(f.peer); await gateway.restoreTransfers();
  assert.equal(f.peer.txPool.contains(f.body.tx), false); assert.equal(await gateway.txStatus(f.body.tx), 'applied');
  assert.equal((await gateway.submitTransfer(f.body)).ok, true);
  assert.equal(f.peer.txPool.contains(f.body.tx), false); assert.equal(f.sent.length, 3);
});

test('shutdown drains waiting move batches and durable transfers in either completion order', async t => {
  for (const first of ['moves', 'transfers']) await t.test(`${first} finish first`, async t => {
    const replies = Promise.withResolvers(), sent = Promise.withResolvers();
    const update = Promise.withResolvers(), updating = Promise.withResolvers();
    let sends = 0, updates = 0, stopped = false;
    const f = await fixture(t, { answer: async () => {
      if (++sends === 3) sent.resolve();
      await replies.promise; return ResultCode.OK;
    } });
    const batches = [], appended = [];
    f.gateway.checkBatch = async bodies => { batches.push(bodies.length); return bodies.map(() => ({ error: null })); };
    f.gateway.api.post = async prepared => { appended.push(prepared.id); };
    f.peer.base.update = async () => { updates++; updating.resolve(); await update.promise; };
    const moves = Promise.all([1, 2, 3].map(id => f.gateway.submit({ prepared: { id } })));
    const transfer = f.gateway.submitTransfer(f.body);
    let stopping;
    try {
      await Promise.all([sent.promise, updating.promise]);
      stopping = f.gateway.stop().then(() => { stopped = true; });
      assert.equal(f.gateway.mineView.stopped, true);
      assert.deepEqual(await f.gateway.submit({ prepared: { id: 4 } }), { ok: false, error: 'busy' });
      if (first === 'moves') { update.resolve(); await moves; }
      else { replies.resolve(); await transfer; }
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(stopped, false);
      update.resolve(); replies.resolve();
      await stopping;
      assert.deepEqual(await moves, [{ ok: true }, { ok: true }, { ok: true }]);
      assert.deepEqual(batches, [1, 2]); assert.deepEqual(appended, [1, 2, 3]); assert.equal(updates, 2);
      const result = await transfer;
      assert.equal(result.ok, true); assert.equal(result.receipts.fanoutComplete, true);
      assert.equal(result.receipts.attempts.length, 3); assert.ok(result.receipts.attempts.every(a => a.completedAt));
      assert.deepEqual(fakeNetwork(t, { journalPath: f.journalPath }).fanout.receipt(f.body.tx), result.receipts);
    } finally {
      update.resolve(); replies.resolve();
      await Promise.allSettled([moves, transfer, stopping]);
    }
  });
});

test('HTTP submit answers at the first ACK; status and journal fill in while shutdown drains', async t => {
  const replies = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()];
  const sent = Promise.withResolvers(); let sends = 0;
  const f = await fixture(t, { answer: () => { const reply = replies[sends++]; if (sends === 3) sent.resolve(); return reply.promise; } });
  f.gateway.body = async () => f.body;
  const request = async (method, url) => {
    let status, body;
    await f.gateway.handle({ method, url, socket: { remoteAddress: '127.0.0.1' } },
      { writeHead: value => { status = value; }, end: text => { body = JSON.parse(text); } });
    assert.equal(status, 200); return body;
  };
  const response = request('POST', '/v1/tx/submit'); let stopping;
  try {
    await sent.promise; replies[0].resolve(ResultCode.OK);
    const first = await response;
    assert.equal(first.ok, true); assert.equal(first.receipts.distinctValidatorCount, 1); assert.equal(first.receipts.fanoutComplete, false);
    assert.equal((await request('GET', `/v1/tx/${f.body.tx}`)).receipts.distinctValidatorCount, 1);
    assert.equal((await request('POST', '/v1/tx/submit')).ok, true); assert.equal(sends, 3);
    let stopped = false; stopping = f.gateway.stop().then(() => { stopped = true; });
    await new Promise(resolve => setImmediate(resolve)); assert.equal(stopped, false);
    replies[1].resolve(ResultCode.TX_ALREADY_EXISTS); await new Promise(resolve => setImmediate(resolve));
    assert.equal((await request('GET', `/v1/tx/${f.body.tx}`)).receipts.distinctValidatorCount, 2); assert.equal(stopped, false);
    replies[2].resolve(ResultCode.OK); await stopping;
    const complete = (await request('GET', `/v1/tx/${f.body.tx}`)).receipts;
    assert.equal(complete.fanoutComplete, true); assert.equal(complete.distinctValidatorCount, 3);
    assert.deepEqual(fakeNetwork(t, { journalPath: f.journalPath }).fanout.receipt(f.body.tx), complete);
  } finally { for (const reply of replies) reply.resolve(ResultCode.OK); await Promise.allSettled([response, stopping]); }
});

test('HTTP move answers at the first ACK and keeps the remaining fanout alive', async t => {
  const replies = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()];
  const sent = Promise.withResolvers(); let sends = 0;
  const f = await fixture(t, { answer: () => { const reply = replies[sends++]; if (sends === 3) sent.resolve(); return reply.promise; } });
  f.gateway.body = async () => ({ prepared: { dispatch: { address: h(88) } } });
  f.gateway.checkBatch = async bodies => bodies.map(() => ({ error: null }));
  f.gateway.api.post = () => f.fanout.send(operation()); f.peer.base.update = async () => {};
  let status, body;
  const response = f.gateway.handle({ method: 'POST', url: '/v1/move', socket: { remoteAddress: '127.0.0.1' } },
    { writeHead: value => { status = value; }, end: text => { body = JSON.parse(text); } });
  try {
    await sent.promise; replies[0].resolve(ResultCode.OK); await response;
    assert.equal(status, 200); assert.deepEqual(body, { ok: true });
    assert.equal(f.fanout.receipt(h(99)).distinctValidatorCount, 1); assert.equal(sends, 3);
    replies[1].resolve(ResultCode.OK); replies[2].resolve(ResultCode.OK); await f.fanout.drain();
    assert.equal(f.fanout.receipt(h(99)).fanoutComplete, true);
  } finally { for (const reply of replies) reply.resolve(ResultCode.OK); await response; await f.fanout.drain(); }
});
