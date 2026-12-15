// Regression test for the sidechannel rate-limiter leak (issue #21).
//
// `rateLimits` is keyed by the connection object and was never cleaned up when
// a connection closed or when the sidechannel stopped, so every churned peer
// leaked one entry (and kept the whole connection alive) for the life of the
// process.

import test from 'node:test';
import assert from 'node:assert/strict';
import Sidechannel from '../features/sidechannel/index.js';

function makeSwarm() {
  const handlers = new Map();
  const swarm = {
    connections: [],
    dht: null,
    join() {},
    leave() {},
    flush() {
      return Promise.resolve();
    },
    on(event, cb) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(cb);
    },
  };
  return {
    swarm,
    emit(event, ...args) {
      for (const cb of handlers.get(event) || []) cb(...args);
    },
  };
}

function makeConnection() {
  const closeHandlers = [];
  return {
    userData: null,
    remotePublicKey: null,
    on(event, cb) {
      if (event === 'close') closeHandlers.push(cb);
    },
    close() {
      for (const cb of closeHandlers) cb();
    },
  };
}

function makeSidechannel(swarm) {
  return new Sidechannel(
    { wallet: null, swarm },
    {
      channels: [],
      powEnabled: false,
      inviteRequired: false,
      welcomeRequired: false,
      rateBytesPerSecond: 1024,
      rateBurstBytes: 4096,
    }
  );
}

test('closing a connection releases its rate-limiter entry', async () => {
  const { swarm, emit } = makeSwarm();
  const sc = makeSidechannel(swarm);
  await sc.start();

  const connection = makeConnection();
  emit('connection', connection);
  assert.equal(sc._checkRate(connection, 10), true);
  assert.equal(sc.rateLimits.size, 1, 'a payload must create one limiter entry');

  connection.close();
  assert.equal(sc.rateLimits.size, 0, 'close must drop the limiter entry');
  assert.equal(sc.connections.size, 0);
});

test('stop() clears remaining rate-limiter entries', async () => {
  const { swarm, emit } = makeSwarm();
  const sc = makeSidechannel(swarm);
  await sc.start();

  const connection = makeConnection();
  emit('connection', connection);
  sc._checkRate(connection, 10);
  assert.equal(sc.rateLimits.size, 1);

  await sc.stop();
  assert.equal(sc.rateLimits.size, 0, 'stop() must clear the limiter map');
});
