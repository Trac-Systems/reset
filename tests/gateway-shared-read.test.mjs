import test from 'node:test';
import assert from 'node:assert/strict';
import { SharedReads } from '../features/gateway/shared-read.js';

const later = ms => new Promise(resolve => setTimeout(resolve, ms));

test('Shared reads build a key once per minimum age and share it with every caller', async () => {
  const reads = new SharedReads({ minAgeMs: 100 });
  let builds = 0; const build = async () => ({ n: ++builds });
  const [a, b] = await Promise.all([reads.get('state', build), reads.get('state', build)]);
  assert.deepEqual([a, b, builds], [{ n: 1 }, { n: 1 }, 1]);
  assert.deepEqual(await reads.get('state', build), { n: 1 });
  assert.deepEqual(await reads.get('account/a', build), { n: 2 }, 'other keys build on their own');
  await later(120);
  assert.deepEqual(await reads.get('state', build), { n: 3 });
});

test('Shared reads keep sharing a build that outlives the minimum age, then retry failures at once', async () => {
  const reads = new SharedReads({ minAgeMs: 0 });
  let release; const gate = new Promise(resolve => { release = resolve; });
  let builds = 0;
  const slow = reads.get('state', async () => { builds++; await gate; return 'first'; });
  await later(10);
  const shared = reads.get('state', async () => { builds++; return 'second'; });
  release();
  assert.deepEqual([await slow, await shared, builds], ['first', 'first', 1]);
  await assert.rejects(reads.get('broken', async () => { throw new Error('boom'); }), /boom/);
  assert.equal(await reads.get('broken', async () => 'ok'), 'ok');
});

test('Shared reads stay bounded', async () => {
  const reads = new SharedReads({ minAgeMs: 1000, max: 3 });
  for (const key of ['a', 'b', 'c', 'd']) await reads.get(key, async () => key);
  assert.deepEqual([...reads.entries.keys()], ['b', 'c', 'd']);
});
