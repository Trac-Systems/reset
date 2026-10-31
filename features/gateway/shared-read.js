// Busy gateways get many identical reads: every miner's agent polls state and its account several times a minute,
// and each read builds from a fresh ledger checkout. A read for a key is built at most once per minAgeMs; requests
// in between, and requests while that build is still running, share it. minAgeMs 0 shares only running builds;
// Infinity keeps a finished read until it is evicted (for keys that name an exact ledger version).
export class SharedReads {
  constructor({ minAgeMs = 1000, max = 4096 } = {}) { this.minAgeMs = minAgeMs; this.max = max; this.entries = new Map(); }
  get(key, build) {
    const now = Date.now(), recent = this.entries.get(key);
    if (recent && (!recent.done || now - recent.at < this.minAgeMs)) return recent.pending;
    const entry = { at: now, done: false, pending: Promise.resolve().then(build) };
    this.entries.delete(key); this.entries.set(key, entry);
    if (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value);
    entry.pending.then(() => { entry.done = true; }, () => { if (this.entries.get(key) === entry) this.entries.delete(key); });
    return entry.pending;
  }
}
