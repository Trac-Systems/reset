import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Client } from 'blind-relay';
import Server from 'hyperdht/lib/server.js';
import BlindRelay from '../features/blind-relay/index.js';

const key = n => Buffer.alloc(32, n);
const relayKey = key(3);
const token = key(9);
const payload = { relayThrough: { publicKey: relayKey, token } };

function fixture(t, code) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const swarm = new EventEmitter();
  const socket = Object.assign(new EventEmitter(), {
    publicKey: key(1), userData: null, destroyed: false,
    write() {
      // Close during the channel's opening write so Client.from returns a destroyed client.
      if (code === 'CHANNEL_DESTROYED') this.emit('close');
      return true;
    },
    setKeepAlive() {},
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.emit('close');
    },
  });
  t.after(() => socket.destroy());
  if (code === 'ALREADY_PAIRING') {
    const client = Client.from(socket, { id: socket.publicKey });
    client.pair(false, token, { id: 1 }).on('error', () => {});
  }

  const dht = { connect: () => socket, stats: { relaying: { attempts: 0, successes: 0, aborts: 0 } } };
  const server = Object.assign(Object.create(Server.prototype), { dht, relayKeepAlive: 5000, firewall: async () => false });
  Object.assign(swarm, { keyPair: { publicKey: key(2) }, connections: new Set(), peers: new Map(), dht, server,
    relayThrough: () => null });
  const feature = new BlindRelay({ swarm }, { relays: [relayKey.toString('hex')] });
  return { feature, server, socket };
}

for (const code of ['CHANNEL_DESTROYED', 'ALREADY_PAIRING']) {
  test(`a relay pairing that throws ${code} is dropped without a late timeout crash`, async t => {
    const { feature, server, socket } = fixture(t, code);
    await feature.start();
    t.after(() => feature.stop());

    let destroyedWith;
    const handshake = { rawStream: { destroy(error) { destroyedWith = error; } }, relayPaired: false };
    server._relayConnection(handshake, null, payload, null);
    assert.equal(handshake.relayTimeout, null);
    assert.equal(handshake.relayToken, null);
    assert.equal(handshake.relaySocket, null);
    assert.equal(socket.destroyed, true);
    assert.equal(destroyedWith?.code, code);
    assert.equal(feature.counters.relay_setup_failures, 1);
    t.mock.timers.tick(16_000);
  });
}

test('without the feature, the pairing failure leaves a timeout that throws ReferenceError', t => {
  const { server } = fixture(t, 'CHANNEL_DESTROYED');
  const handshake = { rawStream: {}, relayPaired: false };
  assert.throws(() => server._relayConnection(handshake, null, payload, null), { code: 'CHANNEL_DESTROYED' });
  assert.throws(() => t.mock.timers.tick(16_000), { name: 'ReferenceError', message: /Cannot access 'dht' before initialization/ });
});
