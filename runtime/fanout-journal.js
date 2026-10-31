import fs from 'fs';
import path from 'path';

// One journal per MSB store, owned by that store's single process. 'as' uses
// O_SYNC on Node and Pear/Bare (Bare has no fsync). Append-only snapshots avoid
// a rename window that could discard the pre-send intent after a process crash.
export class FanoutJournal {
  constructor(filename) {
    if (typeof filename !== 'string' || !path.isAbsolute(filename)) throw new Error('fanout_journal_path_required');
    this.filename = filename; this.records = new Map(); this.failed = false;
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    let bytes;
    try { bytes = fs.readFileSync(filename); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (bytes) {
      const end = bytes.lastIndexOf(10) + 1;
      for (const line of bytes.subarray(0, end).toString('utf8').split('\n').filter(Boolean)) {
        const record = JSON.parse(line);
        if (!/^[0-9a-f]{64}$/.test(record.operationHash)) throw new Error('fanout_journal_corrupt');
        this.records.set(record.operationHash, record);
      }
      // Only an interrupted final append may be discarded; a corrupt complete
      // record fails closed. Retry then uses the last complete snapshot.
      if (end !== bytes.length) {
        const fd = fs.openSync(filename, fs.constants.O_WRONLY | fs.constants.O_SYNC);
        try { fs.ftruncateSync(fd, end); if (fs.fsyncSync) fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      }
    }
    const fd = fs.openSync(filename, 'as', 0o600); fs.closeSync(fd);
    fs.chmodSync(filename, 0o600);
    if (fs.fsyncSync) {
      const dir = fs.openSync(path.dirname(filename), 'r');
      try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
    }
  }
  get(hash) { const value = this.records.get(hash); return value ? JSON.parse(JSON.stringify(value)) : null; }
  values() { return [...this.records.keys()].map(hash => this.get(hash)); }
  put(record) {
    if (this.failed) throw new Error('fanout_journal_unavailable');
    const text = JSON.stringify(record) + '\n';
    try {
      fs.writeFileSync(this.filename, text, { flag: 'as', mode: 0o600 });
      this.records.set(record.operationHash, JSON.parse(text));
      return this.get(record.operationHash);
    } catch (error) { this.failed = true; throw error; }
  }
}
