import b4a from 'b4a';
import tracCryptoApi from 'trac-crypto-api';
import { bufferToAddress } from 'trac-msb/src/core/state/utils/address.js';
import { CONNECTION_STATUS } from 'trac-msb/src/utils/constants.js';

// The MSB observer discovers and retries writers continuously, but counts legacy
// sessions as connected. A failed probe pins a session to legacy with no further
// health checks. Retire those sessions so the observer can negotiate v1 again.
export class ValidatorConnections {
  constructor(bus, fanout, { pollMs = 1000, retryMs = 30000, logMs = 300000,
    now = Date.now, log = line => console.log(line) } = {}) {
    this.bus = bus; this.network = bus.network; this.fanout = fanout;
    this.pollMs = pollMs; this.retryMs = retryMs; this.logMs = logMs;
    this.now = now; this.log = log;
    this.connections = new Map(); this.current = null;
    this.running = false; this.checking = null; this.timer = null;
    this.reading = null; this.discovering = null; this.cancelSample = null;
    this.lastLog = null; this.degraded = null; this.nextRepair = 0; this.nextDiscovery = 0; this.cursor = 0;
  }
  snapshot() { return this.current && { ...this.current }; }
  start() {
    if (this.running) return;
    this.running = true;
    void this.check();
    this.timer = setInterval(() => { void this.check(); }, this.pollMs);
    this.timer.unref?.();
  }
  stop() {
    this.running = false; clearInterval(this.timer); this.timer = null;
    this.cancelSample?.();
    for (const entry of this.connections.values()) entry.connection.off('close', entry.onClose);
    this.connections.clear();
  }
  check() {
    if (!this.running) return Promise.resolve();
    return this.checking ??= this.inspect().catch(error => {
      if (this.running) this.log('[validators] ' + JSON.stringify({ event: 'error', error: error.message }));
    }).finally(() => { this.checking = null; });
  }
  async sample() {
    // Keep at most one underlying read. A stalled store must not stop transport
    // recovery or the periodic log, nor accumulate more reads on every tick.
    if (this.reading) return null;
    const reading = this.fanout.validatorStatus();
    this.reading = reading;
    reading.finally(() => { if (this.reading === reading) this.reading = null; }).catch(() => {});
    let timer;
    try {
      return await Promise.race([reading, new Promise(resolve => {
        this.cancelSample = () => resolve(null);
        timer = setTimeout(this.cancelSample, this.pollMs);
      })]);
    } finally { clearTimeout(timer); this.cancelSample = null; }
  }
  async inspect() {
    const manager = this.network.validatorConnectionManager, now = this.now();
    const keys = new Set(manager.connectedValidators());
    for (const [key, entry] of this.connections) {
      if ((!keys.has(key) || manager.getConnection(key) !== entry.connection) && (!entry.retiring || entry.closed)) {
        entry.connection.off('close', entry.onClose); this.connections.delete(key);
      }
    }
    for (const key of keys) {
      const connection = manager.getConnection(key);
      if (!connection || this.connections.has(key)) continue;
      // Run after MSB's close listeners have removed the old session.
      const entry = { connection, since: now, closed: false, retiring: false };
      const onClose = () => { entry.closed = true; void Promise.resolve().then(() => this.check()); };
      connection.on('close', onClose);
      entry.onClose = onClose; this.connections.set(key, entry);
    }
    let counts;
    try { counts = await this.sample(); }
    catch (error) { if (this.running) this.log('[validators] ' + JSON.stringify({ event: 'error', error: error.message })); }
    if (!this.running) return;
    counts ??= { ...this.fanout.validatorConnectionStatus(), eligible: null };
    this.current = counts;
    const degraded = counts.eligible === null ? (counts.v1Ready < 3 ? true : null) : counts.eligible < 3;
    if (degraded !== null && degraded !== this.degraded) {
      this.emit(degraded ? 'degraded' : this.degraded === null ? 'status' : 'recovered');
      this.degraded = degraded;
    }
    if (this.lastLog === null) {
      if (degraded === null) this.emit('status');
      this.lastLog = now;
    }
    else if (now - this.lastLog >= this.logMs) { this.emit('status'); this.lastLog = now; }
    // A fourth usable validator leaves room for a disconnect or a sender that
    // is itself a validator. Never interrupt a healthy v1 session to get it.
    if (counts.eligible >= 4) return;
    if (now >= this.nextRepair) for (const [key, entry] of this.connections) {
      const { connection, since } = entry;
      if (now - since < this.retryMs || manager.getConnection(key) !== connection) continue;
      const session = connection.protocolSession;
      if (!connection.destroyed && !connection.destroying && session?.preferredProtocol === 'v1' &&
        typeof session.sendHealthCheck === 'function') continue;
      this.nextRepair = now + this.retryMs;
      this.emit('reconnect', { validator: key });
      // remove() alone only half-closes the stream. A fresh socket is essential:
      // tryConnect() otherwise reuses the session whose protocol is immutable.
      entry.retiring = true;
      manager.remove(key);
      connection.destroy();
      break;
    }
    if (now >= this.nextDiscovery && !this.discovering) {
      this.nextDiscovery = now + this.retryMs;
      this.discovering = this.discover().catch(error => {
        if (this.running) this.emit('discovery_error', { error: error.message });
      }).finally(() => { this.discovering = null; });
    }
  }
  async discover() {
    const { state, config } = this.bus, manager = this.network.validatorConnectionManager;
    if (manager.maxConnectionsReached()) return;
    const keys = new Set();
    // The MSB observer caches missing writer-address mappings indefinitely.
    // A fresh scan also recovers writers whose mapping arrived after discovery.
    for await (const { key, value } of state.base.system.list()) {
      if (!this.running) return;
      if (!key || key.byteLength !== 32 || !value || value.isRemoved) continue;
      const registered = await state.getRegisteredWriterKey(b4a.toString(key, 'hex'));
      if (!registered || registered.byteLength !== config.addressLength) continue;
      const address = bufferToAddress(registered, config.addressPrefix);
      const publicKey = address && tracCryptoApi.address.decode(address);
      if (publicKey) keys.add(b4a.toString(publicKey, 'hex'));
    }
    const candidates = await this.fanout.eligibleValidators([...keys]);
    if (!this.running || !candidates.length) return;
    // Rotate the starting point so offline writers cannot monopolize retries.
    const start = this.cursor % candidates.length;
    let attempts = 0;
    for (let i = 0; i < candidates.length && attempts < 4; i++) {
      const position = (start + i) % candidates.length, key = candidates[position];
      if (!this.running || manager.maxConnectionsReached()) return;
      const entry = this.connections.get(key);
      if (manager.connected(key) || this.network.isConnectionPending(key) || (entry?.retiring && !entry.closed)) continue;
      this.cursor = position + 1; attempts++;
      const result = await this.network.tryConnect(key, 'validator');
      // tryConnect() only joins unknown swarm peers. A known peer can have
      // exhausted its implicit retries after MSB's close handler called leavePeer.
      // Reassert the explicit join through the public API, preserving bans and
      // the network's pending-attempt limit. Existing sockets are not duplicated.
      if (this.running && result !== CONNECTION_STATUS.IGNORED && !manager.connected(key))
        this.network.swarm.joinPeer(b4a.from(key, 'hex'));
    }
  }
  emit(event, extra = {}) {
    this.log('[validators] ' + JSON.stringify({ event, ...this.current, ...extra }));
  }
}
