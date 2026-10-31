import test from 'node:test';
import assert from 'node:assert/strict';
import { Gateway } from '../features/gateway/index.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// A gateway whose checks, appends and view updates take time, as on a busy server.
function busyGateway({ checkMs = 20, updateMs = 30, ...options } = {}) {
  const log = { batches: [], appended: [], updates: 0, answeredBeforeUpdate: 0 };
  const peer = { base: { view: { version: 0 }, update: async () => { await sleep(updateMs); log.updates++; } },
    config: {}, protocol: { instance: { api: { post: async prepared => {
      await sleep(1); if (prepared.fail) throw new Error('append failed'); log.appended.push(prepared.id); } } } } };
  const gateway = new Gateway(peer, { autoBeat: false, ...options });
  gateway.checkBatch = async bodies => {
    log.batches.push(bodies.length); await sleep(checkMs);
    return bodies.map(b => b.prepared.bad ? { error: 'puzzle' } : b.prepared.replay ? { replay: true } : { error: null });
  };
  return { gateway, log };
}
const move = (id, extra = {}) => ({ prepared: { id, ...extra }, signature: 's' + id, nonce: 'n' + id });

test('moves waiting together are checked, appended and updated as one batch', async () => {
  const { gateway, log } = busyGateway();
  const started = Date.now();
  const results = await Promise.all(Array.from({ length: 40 }, (_, i) => gateway.submit(move(i))));
  const took = Date.now() - started;
  assert.ok(results.every(r => r.ok), JSON.stringify(results));
  assert.deepEqual(log.appended, Array.from({ length: 40 }, (_, i) => i));   // appended in arrival order
  assert.deepEqual(log.batches, [1, 39]);
  assert.equal(log.updates, 2);
  // One at a time this takes 40 x (20 + 1 + 30) ms = ~2 s.
  assert.ok(took < 1000, `took ${took} ms`);
  assert.equal(gateway.queued, 0);
});

test('a batch never exceeds moveBatch', async () => {
  const { gateway, log } = busyGateway({ moveBatch: 10 });
  await Promise.all(Array.from({ length: 25 }, (_, i) => gateway.submit(move(i))));
  assert.deepEqual(log.batches, [1, 10, 10, 4]);
});

test('refused, replayed and failing moves answer alone; a full gateway answers busy', async () => {
  const { gateway, log } = busyGateway({ maxQueue: 5 });
  const runs = [gateway.submit(move('a', { bad: true })), gateway.submit(move('b', { replay: true })), gateway.submit(move('x', { fail: true })),
    gateway.submit(move('c')), gateway.submit(move('d'))];
  assert.deepEqual(await gateway.submit(move('e')), { ok: false, error: 'busy' });
  assert.deepEqual(await Promise.all(runs), [{ ok: false, error: 'puzzle' }, { ok: true }, { ok: false, error: 'append failed' },
    { ok: true }, { ok: true }]);
  assert.deepEqual(log.appended, ['c', 'd']);
  assert.equal(gateway.queued, 0);
  assert.deepEqual(await gateway.submit(move('f')), { ok: true });
});

test('a failed check or update answers every move of its batch with the error', async () => {
  const { gateway } = busyGateway();
  gateway.peer.base.update = async () => { throw new Error('update failed'); };
  assert.deepEqual(await Promise.all([gateway.submit(move(1)), gateway.submit(move(2))]),
    [{ ok: false, error: 'update failed' }, { ok: false, error: 'update failed' }]);
  gateway.checkBatch = async () => { throw new Error('view closed'); };
  assert.deepEqual(await gateway.submit(move(3)), { ok: false, error: 'view closed' });
  assert.equal(gateway.queued, 0);
});

test('stop waits for moves in flight', async () => {
  const { gateway, log } = busyGateway();
  const runs = Array.from({ length: 6 }, (_, i) => gateway.submit(move(i)));
  await gateway.stop();
  assert.equal(log.appended.length, 6);
  assert.ok((await Promise.all(runs)).every(r => r.ok));
  assert.deepEqual(await gateway.submit(move(9)), { ok: false, error: 'busy' });
});
