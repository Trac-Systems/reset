import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import Hyperswarm from 'hyperswarm';
import PeerInfo from 'hyperswarm/lib/peer-info.js';
import ConnectionManager from 'trac-msb/src/core/network/services/ConnectionManager.js';
import ValidatorObserverService from 'trac-msb/src/core/network/services/ValidatorObserverService.js';
import ProtocolSession from 'trac-msb/src/core/network/protocols/ProtocolSession.js';
import { createConfig, ENV } from 'trac-msb/src/config/env.js';
import { publicKeyToAddress } from 'trac-msb/src/utils/helpers.js';
import { EventType, ResultCode, CONNECTION_STATUS } from 'trac-msb/src/utils/constants.js';
import { fanOutValidatorSends } from '../runtime/fanout.js';
import { ValidatorConnections } from '../runtime/validator-connections.js';
import Gateway from '../features/gateway/index.js';
import { h, wallet, operation } from './helpers/fanout.mjs';

const flush = () => new Promise(resolve => setImmediate(resolve));

class Connection extends EventEmitter {
  constructor(protocol = 'v1') {
    super(); this.destroyed = false; this.destroying = false; this.ends = 0; this.destroys = 0;
    this.protocolSession = { preferredProtocol: protocol, sendHealthCheck: async () => ResultCode.OK };
  }
  end() { this.ends++; }
  destroy() {
    if (this.destroyed) return;
    this.destroys++; this.destroying = true;
    if (!this.delayClose) this.finishClose();
  }
  finishClose() { this.destroyed = true; this.emit('close'); }
}

function fixture(t, { size = 4, maxValidators = 50 } = {}) {
  const config = createConfig(ENV.MAINNET, { enableInteractiveMode: false, maxValidators,
    pollInterval: 1, validatorConnectionAttemptDelay: 0 });
  const manager = new ConnectionManager(config), rows = [], mappings = new Map(), nodes = new Map();
  const hidden = new Set(), pending = new Set(), offline = new Set(), dials = [], joins = [], sent = [], logs = [];
  let scans = 0;
  const state = {
    base: { view: { core: { signedLength: 1, fork: 0 } }, system: { core: { length: 1, fork: 0 },
      async *list() { scans++; yield* rows; } } },
    getRegisteredWriterKey: async key => hidden.has(key) ? null : mappings.get(key),
    getNodeEntry: async address => nodes.get(address), getAdminEntry: async () => null,
    getActiveWriterCount: async () => rows.length
  };
  function writer(key, options = {}) {
    const writingKey = h(rows.length + 1000), address = publicKeyToAddress(key, config);
    rows.push({ key: Buffer.from(writingKey, 'hex'), value: { isIndexer: false, isRemoved: false, ...options } });
    mappings.set(writingKey, Buffer.from(address)); nodes.set(address, { isWriter: true, isIndexer: false, ...options });
    return writingKey;
  }
  const keys = Array.from({ length: size }, (_, i) => h(i + 10));
  keys.forEach(key => writer(key));
  function connect(key, protocol = 'v1') {
    const connection = new Connection(protocol); manager.addValidator(key, connection); return connection;
  }
  const network = { validatorConnectionManager: manager, validatorMessageOrchestrator: {},
    swarm: { joinPeer: key => joins.push(key.toString('hex')) },
    isConnectionPending: key => pending.has(key),
    async tryConnect(key, type) {
      dials.push({ key, type });
      if (offline.has(key)) return CONNECTION_STATUS.PENDING;
      connect(key); return CONNECTION_STATUS.CONNECTED;
    } };
  manager.sendSingleMessage = async (_, key) => { sent.push(key); return ResultCode.OK; };
  const records = new Map();
  const journal = { get: key => records.get(key), values: () => records.values(),
    put: record => { records.set(record.operationHash, record); return record; } };
  const fanout = fanOutValidatorSends(network, { config, state, wallet, journal, waitMs: 0 });
  const bus = { config, state, wallet, network };
  let time = 0;
  const monitor = new ValidatorConnections(bus, fanout, { now: () => time,
    log: line => { assert.ok(line.startsWith('[validators] ')); logs.push(JSON.parse(line.slice(13))); } });
  t.after(async () => { monitor.stop(); await fanout.drain(); });
  return { config, state, bus, network, manager, keys, rows, nodes, mappings, hidden, pending, offline,
    dials, joins, sent, logs, fanout, monitor, connect, writer, scans: () => scans, setTime: value => { time = value; } };
}

test('pinned protocol probe failure stays legacy on that session; a new session negotiates v1', async t => {
  t.mock.method(console, 'warn', () => {});
  const f = fixture(t); let sends = 0, failing = true;
  const v1 = { send: async () => { sends++; if (failing) throw new Error(`timed out after ${f.config.pendingRequestTimeout} ms`); return ResultCode.OK; } };
  const session = new ProtocolSession({}, v1, wallet, f.config);
  await session.probe(); assert.equal(session.preferredProtocol, 'legacy');
  failing = false;
  await session.probe(); session.setV1AsPreferredProtocol();
  assert.equal(await session.sendHealthCheck(), ResultCode.OK);
  assert.equal(session.isHealthCheckSupported(), false);
  assert.equal(session.preferredProtocol, 'legacy'); assert.equal(sends, 1);
  const fresh = new ProtocolSession({}, v1, wallet, f.config);
  await fresh.probe(); assert.equal(fresh.preferredProtocol, 'v1'); assert.equal(sends, 2);
});

test('pinned health-check removal, observer re-dial and fanout recovery keep three distinct sends', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const f = fixture(t, { size: 3 }); f.keys.forEach(key => f.connect(key));
  const observer = new ValidatorObserverService(f.network, f.state, wallet.address, f.config);
  t.after(() => observer.stopValidatorObserver());
  await observer.start(); t.mock.timers.tick(0); await flush();
  f.monitor.start(); await f.monitor.check(); await f.monitor.discovering;
  const health = new EventEmitter(); health.has = () => true;
  const stopped = []; health.stop = key => stopped.push(key); f.manager.subscribeToHealthChecks(health);
  const old = f.manager.getConnection(f.keys[2]); old.protocolSession.sendHealthCheck = async () => ResultCode.UNEXPECTED_ERROR;
  assert.equal(f.config.validatorHealthCheckFailureThreshold, 3);
  const failTwice = async () => {
    for (let i = 0; i < 2; i++) {
      health.emit(EventType.VALIDATOR_HEALTH_CHECK, f.keys[2], `failed-${i}`); await flush();
      assert.equal(f.manager.connectionCount(), 3); assert.equal(old.ends, 0); assert.equal(stopped.length, 0);
    }
  };
  await failTwice();
  old.protocolSession.sendHealthCheck = async () => ResultCode.OK;
  health.emit(EventType.VALIDATOR_HEALTH_CHECK, f.keys[2], 'recovered'); await flush();
  old.protocolSession.sendHealthCheck = async () => ResultCode.UNEXPECTED_ERROR;
  await failTwice(); // A successful probe resets the consecutive-failure count.
  health.emit(EventType.VALIDATOR_HEALTH_CHECK, f.keys[2], 'third-failure'); await flush();
  assert.equal(f.manager.connectionCount(), 2); assert.ok(stopped.includes(f.keys[2])); assert.equal(old.ends, 1);
  await assert.rejects(f.fanout.send(operation()), /not_enough_validators/); assert.equal(f.sent.length, 0);
  old.destroy(); await flush();
  assert.deepEqual(f.logs.at(-1), { event: 'degraded', connected: 2, v1Ready: 2, eligible: 2 });
  t.mock.timers.tick(1); await flush(); await f.monitor.check(); await f.monitor.discovering;
  assert.equal(f.dials.length, 1); assert.equal(f.dials[0].key, f.keys[2]);
  assert.notEqual(f.manager.getConnection(f.keys[2]), old);
  assert.deepEqual(f.logs.at(-1), { event: 'recovered', connected: 3, v1Ready: 3, eligible: 3 });
  await f.fanout.send(operation()); await f.fanout.drain(); assert.equal(new Set(f.sent).size, 3);
});

test('closing a retired validator session preserves its replacement and three-way fanout', async t => {
  const f = fixture(t, { size: 3 }); f.keys.forEach(key => f.connect(key));
  f.monitor.start(); await f.monitor.check(); await f.monitor.discovering;
  const key = f.keys[2], old = f.manager.getConnection(key);
  f.manager.remove(key);
  const replacement = f.connect(key);
  old.destroy(); await flush(); await f.monitor.check();
  assert.equal(f.manager.getConnection(key), replacement); assert.equal(replacement.ends, 0);
  assert.deepEqual(f.monitor.snapshot(), { connected: 3, v1Ready: 3, eligible: 3 });
  await f.fanout.send(operation()); await f.fanout.drain();
  assert.equal(new Set(f.sent).size, 3); assert.equal(f.dials.length, 0);
});

for (const maxValidators of [3, 50]) test(`legacy session is replaced by the pinned observer with maxValidators=${maxValidators}`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const f = fixture(t, { size: 3, maxValidators });
  const healthy = f.keys.slice(0, 2).map(key => f.connect(key));
  const old = f.connect(f.keys[2], 'legacy');
  const observer = new ValidatorObserverService(f.network, f.state, wallet.address, f.config);
  t.after(() => observer.stopValidatorObserver());
  await observer.start(); t.mock.timers.tick(0); await flush();
  assert.equal(f.dials.length, 0, 'the upstream observer skips already-connected legacy validators');
  f.monitor.start(); await f.monitor.check(); await f.monitor.discovering;
  assert.deepEqual(f.monitor.snapshot(), { connected: 3, v1Ready: 2, eligible: 2 });
  f.setTime(29999); await f.monitor.check(); await f.monitor.discovering; assert.equal(old.destroys, 0);
  f.setTime(30000); await f.monitor.check(); await f.monitor.discovering; assert.equal(old.destroys, 1);
  t.mock.timers.tick(1); await flush(); await f.monitor.check(); await f.monitor.discovering;
  assert.equal(f.dials.length, 1); assert.equal(f.dials[0].type, 'validator');
  assert.deepEqual(f.monitor.snapshot(), { connected: 3, v1Ready: 3, eligible: 3 });
  assert.ok(healthy.every(connection => connection.destroys === 0));
  assert.deepEqual(f.logs.map(row => row.event), ['degraded', 'reconnect', 'recovered']);
});

test('fresh discovery recovers a writer-address mapping cached as missing by the pinned observer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 });
  const f = fixture(t, { size: 3 });
  f.connect(f.keys[0]); f.connect(f.keys[1]);
  const writingKey = f.rows[2].key.toString('hex'); f.hidden.add(writingKey);
  const observer = new ValidatorObserverService(f.network, f.state, wallet.address, f.config);
  t.after(() => observer.stopValidatorObserver());
  await observer.start(); t.mock.timers.tick(0); await flush();
  assert.equal(f.dials.length, 0); assert.equal(f.scans(), 1);
  f.hidden.delete(writingKey); f.state.base.view.core.signedLength++;
  t.mock.timers.tick(2000); await flush();
  assert.equal(f.scans(), 2, 'the writer list was scanned again after its TTL');
  assert.equal(f.dials.length, 0, 'upstream scan keeps its negative identity cache');
  f.monitor.start(); await f.monitor.check(); await f.monitor.discovering; await f.monitor.check(); await f.monitor.discovering;
  assert.deepEqual(f.dials, [{ key: f.keys[2], type: 'validator' }]);
  assert.deepEqual(f.monitor.snapshot(), { connected: 3, v1Ready: 3, eligible: 3 });
});

test('discovery uses current eligibility, skips self, removed and pending writers, and respects the cap', async t => {
  const f = fixture(t, { size: 8, maxValidators: 3 });
  f.rows[0].value.isRemoved = true;
  f.nodes.set(publicKeyToAddress(f.keys[1], f.config), { isWriter: false });
  const admin = publicKeyToAddress(f.keys[2], f.config);
  f.nodes.set(admin, { isIndexer: true, isWriter: true });
  f.state.getAdminEntry = async () => ({ address: admin });
  f.state.getActiveWriterCount = async () => f.config.maxWritersForAdminIndexerConnection;
  f.pending.add(f.keys[3]); f.writer(wallet.publicKey);
  f.rows.push(f.rows[4]); // Duplicate writer identity cannot produce duplicate dials.
  f.rows.push({ key: Buffer.alloc(3), value: {} });
  f.monitor.start(); await f.monitor.check(); await f.monitor.discovering; await f.monitor.check(); await f.monitor.discovering;
  assert.deepEqual(f.dials.map(row => row.key), f.keys.slice(4, 7));
  assert.equal(f.manager.connectionCount(), 3);
});

test('failed discovery attempts are paced and rotated; a healthy margin stops retries', async t => {
  const f = fixture(t, { size: 6 }); f.keys.forEach(key => f.offline.add(key));
  f.monitor.start(); await f.monitor.check(); await f.monitor.discovering; assert.equal(f.dials.length, 4);
  assert.deepEqual(f.joins, f.keys.slice(0, 4), 'pending dials reassert explicit joins');
  f.setTime(29999); await f.monitor.check(); await f.monitor.discovering; assert.equal(f.dials.length, 4);
  f.setTime(30000); await f.monitor.check(); await f.monitor.discovering; assert.equal(f.dials.length, 8);
  assert.deepEqual(f.dials.slice(4, 6).map(row => row.key), f.keys.slice(4));
  f.keys.slice(0, 4).forEach(key => f.connect(key));
  const legacy = f.connect(f.keys[4], 'legacy');
  f.setTime(60000); await f.monitor.check(); await f.monitor.discovering; f.setTime(120000); await f.monitor.check(); await f.monitor.discovering;
  assert.equal(f.dials.length, 8); assert.equal(legacy.destroys, 0);
});

test('public Hyperswarm join revives exhausted implicit retries without clearing a ban', () => {
  const publicKey = Buffer.from(h(10), 'hex'), peer = new PeerInfo({ publicKey, relayAddresses: null });
  peer.attempts = 4; assert.equal(peer._updatePriority(), false);
  const queued = [], swarm = { _upsertPeer: () => peer, explicitPeers: new Set(),
    _allConnections: new Map(), _enqueue: value => queued.push(value) };
  Hyperswarm.prototype.joinPeer.call(swarm, publicKey);
  assert.equal(peer.explicit, true); assert.equal(peer.attempts, 3); assert.deepEqual(queued, [peer]);
  peer.banned = true; Hyperswarm.prototype.joinPeer.call(swarm, publicKey);
  assert.equal(peer.banned, true); assert.equal(queued.length, 1);
});

test('a dial ignored at the MSB pending limit does not force a swarm connection', async t => {
  const f = fixture(t, { size: 3 });
  f.network.tryConnect = async () => CONNECTION_STATUS.IGNORED;
  f.monitor.start(); await f.monitor.check(); await f.monitor.discovering;
  assert.equal(f.joins.length, 0); assert.equal(f.manager.connectionCount(), 0);
});

test('retirement waits for socket close before gateway discovery can re-dial', async t => {
  const f = fixture(t, { size: 3 }); f.connect(f.keys[0]); f.connect(f.keys[1]);
  const old = f.connect(f.keys[2], 'legacy'); old.delayClose = true;
  f.monitor.start(); await f.monitor.check(); await f.monitor.discovering;
  f.setTime(30000); await f.monitor.check(); await f.monitor.discovering; assert.equal(old.destroys, 1); assert.equal(f.dials.length, 0);
  f.setTime(60000); await f.monitor.check(); await f.monitor.discovering; assert.equal(f.dials.length, 0);
  old.finishClose(); await flush();
  f.setTime(90000); await f.monitor.check(); await f.monitor.discovering; await f.monitor.check(); await f.monitor.discovering;
  assert.equal(f.dials.length, 1); assert.equal(f.monitor.snapshot().eligible, 3);
});

test('five-minute count lines and immediate drop/recovery lines do not repeat on every sample', async t => {
  const f = fixture(t); f.keys.forEach(key => f.connect(key));
  f.monitor.start(); await f.monitor.check(); await f.monitor.discovering;
  assert.deepEqual(f.logs, [{ event: 'status', connected: 4, v1Ready: 4, eligible: 4 }]);
  f.pending.add(f.keys[2]); f.pending.add(f.keys[3]);
  f.manager.getConnection(f.keys[3]).destroy(); await flush();
  f.manager.getConnection(f.keys[2]).destroy(); await flush();
  assert.deepEqual(f.logs.at(-1), { event: 'degraded', connected: 2, v1Ready: 2, eligible: 2 });
  f.setTime(299999); await f.monitor.check(); await f.monitor.discovering; assert.equal(f.logs.length, 2);
  f.setTime(300000); await f.monitor.check(); await f.monitor.discovering;
  assert.deepEqual(f.logs.at(-1), { event: 'status', connected: 2, v1Ready: 2, eligible: 2 });
  f.connect(f.keys[2]); await f.monitor.check(); await f.monitor.discovering;
  assert.deepEqual(f.logs.at(-1), { event: 'recovered', connected: 3, v1Ready: 3, eligible: 3 });
  await f.monitor.check(); await f.monitor.discovering; assert.equal(f.logs.length, 4);
  f.setTime(600000); await f.monitor.check(); await f.monitor.discovering; assert.equal(f.logs.at(-1).event, 'status');
  const copy = f.monitor.snapshot(); copy.eligible = 100; assert.equal(f.monitor.snapshot().eligible, 3);
});

test('stop cancels timers/listeners and an in-flight check cannot reconnect or log later', async t => {
  const f = fixture(t, { size: 3 }); const connections = f.keys.map(key => f.connect(key, 'legacy'));
  let release, reads = 0;
  f.fanout.validatorStatus = () => { reads++; return new Promise(resolve => { release = resolve; }); };
  f.monitor.start(); f.monitor.start(); const checking = f.monitor.check();
  assert.equal(reads, 1); assert.ok(connections.every(connection => connection.listenerCount('close') === 2));
  f.setTime(300000); f.monitor.stop(); f.monitor.stop();
  release({ connected: 3, v1Ready: 0, eligible: 0 }); await checking;
  assert.equal(f.monitor.timer, null); assert.equal(f.monitor.connections.size, 0);
  assert.ok(connections.every(connection => connection.listenerCount('close') === 1 && connection.destroys === 0));
  assert.equal(f.dials.length, 0); assert.equal(f.logs.length, 0);
});

test('a stalled eligibility read does not block count logs or accumulate lookups', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const f = fixture(t); f.keys.forEach(key => f.connect(key));
  let reads = 0;
  f.fanout.validatorStatus = () => { reads++; return new Promise(() => {}); };
  f.monitor.start();
  t.mock.timers.tick(1000); await f.monitor.check();
  assert.deepEqual(f.monitor.snapshot(), { connected: 4, v1Ready: 4, eligible: null });
  for (let i = 1; i <= 3; i++) { f.setTime(i * 300000); await f.monitor.check(); }
  assert.equal(reads, 1); assert.equal(f.logs.filter(row => row.event === 'status').length, 4);
  assert.equal(f.dials.length, 0);
});

test('stalled discovery stays single-flight, leaves monitoring live, and cannot dial after stop', async t => {
  const f = fixture(t, { size: 3 }); f.connect(f.keys[0]); f.connect(f.keys[1]);
  const mapping = f.state.getRegisteredWriterKey; let release, reads = 0;
  f.state.getRegisteredWriterKey = key => { reads++; return new Promise(resolve => { release = () => resolve(mapping(key)); }); };
  f.monitor.start(); await f.monitor.check(); await flush();
  const discovery = f.monitor.discovering;
  f.setTime(300000); await f.monitor.check();
  assert.equal(reads, 1); assert.equal(f.monitor.snapshot().eligible, 2);
  assert.equal(f.logs.at(-1).event, 'status');
  f.monitor.stop(); release(); await discovery;
  assert.equal(f.dials.length, 0);
});

test('membership changes and failed reads are unknown samples, never false recovery or authorization', async t => {
  const f = fixture(t); f.keys.forEach(key => f.connect(key));
  f.monitor.start(); await f.monitor.check();
  const getNodeEntry = f.state.getNodeEntry;
  f.state.base.view.core.signedLength++;
  f.state.getNodeEntry = async address => {
    f.state.base.view.core.signedLength++; return getNodeEntry(address);
  };
  await f.monitor.check();
  assert.deepEqual(f.monitor.snapshot(), { connected: 4, v1Ready: 4, eligible: null });
  assert.equal(f.logs.length, 1, 'a view update is not a validator outage');
  f.state.getNodeEntry = async () => { throw new Error('view temporarily unavailable'); };
  await f.monitor.check(); await f.monitor.discovering;
  assert.equal(f.monitor.snapshot().eligible, null);
  assert.ok(f.logs.some(row => row.event === 'error'));
  assert.equal(f.dials.length, 0);
  f.state.getNodeEntry = getNodeEntry; await f.monitor.check();
  assert.equal(f.monitor.snapshot().eligible, 4);
  assert.equal(f.logs.filter(row => row.event === 'recovered').length, 0);
});

test('repeated session replacement keeps listener and connection tracking bounded', async t => {
  const f = fixture(t, { size: 3 }); f.keys.slice(0, 2).forEach(key => f.connect(key));
  let old = f.connect(f.keys[2], 'legacy');
  f.monitor.start(); await f.monitor.check(); await f.monitor.discovering;
  for (let cycle = 1; cycle <= 100; cycle++) {
    f.setTime(cycle * 30000); await f.monitor.check(); await f.monitor.discovering;
    assert.equal(old.destroys, 1);
    await f.monitor.check(); await f.monitor.discovering;
    // trac-msb 0.2.34 removes its own close listener with the entry, so a replaced session keeps none.
    assert.equal(old.listenerCount('close'), 0, 'no close listener remains on a replaced session');
    assert.ok(f.monitor.connections.size <= 3);
    const current = f.manager.getConnection(f.keys[2]);
    current.protocolSession.preferredProtocol = 'legacy'; old = current;
  }
});

test('gateway owns monitor lifetime and state counts bypass the ledger read cache', async t => {
  const f = fixture(t); f.keys.forEach(key => f.connect(key));
  let reads = 0;
  const state = { tip: { height: 42 }, counted: 40 };
  const api = { msgExposed: () => true, txExposed: () => true, coinState: async () => { reads++; return state; } };
  const gateway = new Gateway({ base: { view: { version: 1 } }, protocol: { instance: { api } } },
    { msb: f.bus, port: 0, autoBeat: false });
  t.after(() => gateway.stop());
  await gateway.start(); const monitor = gateway.validatorConnections; await monitor.check();
  const first = await fetch(`${gateway.url}/v1/state`).then(response => response.json());
  assert.deepEqual(first.validators, { connected: 4, v1Ready: 4, eligible: 4 });
  assert.deepEqual(first.tip, state.tip);
  f.manager.getConnection(f.keys[3]).destroy(); await flush();
  const second = await fetch(`${gateway.url}/v1/state`).then(response => response.json());
  assert.deepEqual(second.validators, { connected: 3, v1Ready: 3, eligible: 3 }); assert.equal(reads, 1);
  await gateway.stop(); assert.equal(monitor.running, false); assert.equal(monitor.connections.size, 0);
});
