import test from 'node:test';
import assert from 'node:assert/strict';
import { Gateway } from '../features/gateway/index.js';

test('Gateway answers 400 to broken chat and move bodies instead of leaving the rejection unhandled', async t => {
  const unhandled = [];
  const track = error => unhandled.push(error);
  process.on('unhandledRejection', track); t.after(() => process.off('unhandledRejection', track));
  const chat = { postAgent: async () => { throw new Error('signature'); }, postViewer: () => ({ ok: true }), viewerKeyOk: () => true, list: async () => ({}) };
  const peer = { base: { view: { version: 0 } }, config: {}, protocol: { instance: { api: { msgExposed: () => true, txExposed: () => true } } } };
  const gateway = new Gateway(peer, { autoBeat: false, port: 0, chat });
  await gateway.start(); t.after(() => gateway.stop());
  const post = async (path, body) => {
    const response = await fetch(`${gateway.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    return { status: response.status, json: await response.json() };
  };
  assert.deepEqual(await post('/v1/chat/send', '{"message":'), { status: 400, json: { ok: false, error: 'json' } });
  assert.deepEqual(await post('/v1/chat/viewer', 'not json'), { status: 400, json: { ok: false, error: 'json' } });
  assert.deepEqual(await post('/v1/chat/send', JSON.stringify({ message: { addr: 'a'.repeat(64) } })), { status: 400, json: { ok: false, error: 'signature' } });
  assert.deepEqual(await post('/v1/chat/send', 'x'.repeat(20000)), { status: 413, json: { ok: false, error: 'body_too_large' } });
  assert.deepEqual(await post('/v1/move', '{'), { status: 400, json: { ok: false, error: 'json' } });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(unhandled, []);
});
