import { generateUUID, publicKeyToAddress } from 'trac-msb/src/utils/helpers.js';
import { operationToPayload } from 'trac-msb/src/utils/applyOperations.js';
import { normalizeMessageByOperationType } from 'trac-msb/src/utils/normalizers.js';
import { unsafeEncodeApplyOperation } from 'trac-msb/src/utils/protobuf/operationHelpers.js';
import { networkMessageFactory } from 'trac-msb/src/messages/network/v1/networkMessageFactory.js';
import { NETWORK_CAPABILITIES, ResultCode } from 'trac-msb/src/utils/constants.js';
import { FanoutJournal } from './fanout-journal.js';

const KEY = /^[0-9a-f]{64}$/;
const accepted = attempt => ['acknowledged', 'duplicate'].includes(attempt.outcome);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function fanoutReceipt(record) {
  if (!record) return null;
  const attempts = record.attempts ?? [];
  const validators = [...new Set(attempts.filter(accepted).map(a => a.validator))];
  return { version: 1, operationHash: record.operationHash, writer: record.writer ?? record.operation?.txo?.iw ?? null,
    requiredDistinctValidators: 3, distinctValidatorCount: validators.length, validators,
    fanoutComplete: validators.length >= 3, attempts, error: record.error ?? null };
}

// Use the pinned MSB V1 encoder and request/response transport directly. Each
// destination is fixed; the orchestrator cannot rotate to an unjournaled peer.
export function fanOutValidatorSends(network, { config, state, wallet, journalPath, journal = new FanoutJournal(journalPath),
  waitMs = 5000, pollMs = 100 } = {}) {
  if (network.validatorFanout) return network.validatorFanout;
  if (!config || !state || !wallet || !Number.isFinite(waitMs) || waitMs < 0 || !Number.isFinite(pollMs) || pollMs <= 0)
    throw new Error('Invalid fanout configuration');
  const manager = network.validatorConnectionManager;
  const active = new Map();
  const eligibility = new Map();
  let membership = [];
  // Node/admin entries use the signed view; the admin's capacity also depends
  // on the system view. Reuse lookups only while both versions are unchanged.
  function membershipVersion() {
    const core = state.base?.view?.core, system = state.base?.system?.core;
    return core && system ? [core, core.signedLength, core.fork, system, system.length, system.fork] : null;
  }
  const connected = key => {
    const connection = manager.getConnection(key), session = connection?.protocolSession;
    return manager.connectedValidators().includes(key) && connection && !connection.destroyed && !connection.destroying &&
      session?.preferredProtocol === 'v1' && typeof session.sendHealthCheck === 'function';
  };
  async function eligible(message, keys = manager.connectedValidators(), requireConnection = true) {
    const candidates = [...new Set(keys)].filter(key => KEY.test(key) && (!requireConnection || connected(key)));
    const version = membershipVersion();
    if (!version || version.some((value, i) => value !== membership[i])) eligibility.clear();
    membership = version ?? [];
    for (const key of eligibility.keys()) if (!candidates.includes(key)) eligibility.delete(key);
    const valid = await Promise.all(candidates.map(async key => {
      const address = publicKeyToAddress(key, config);
      if (address === message.address) return null;
      let lookup = eligibility.get(key);
      if (!lookup) {
        lookup = (async () => {
          const node = await state.getNodeEntry(address);
          if (!node?.isIndexer) return Boolean(node?.isWriter);
          const admin = await state.getAdminEntry();
          return admin?.address === address && await state.getActiveWriterCount(true) < config.maxWritersForAdminIndexerConnection;
        })();
        eligibility.set(key, lookup);
        lookup.catch(() => { if (eligibility.get(key) === lookup) eligibility.delete(key); });
      }
      const allowed = await lookup;
      return allowed && (!requireConnection || connected(key)) ? key : null;
    }));
    // An update during a lookup cannot authorize a send using the old version.
    if (version && membershipVersion()?.some((value, i) => value !== version[i])) return [];
    return valid.filter(Boolean);
  }
  async function choose(message) {
    const deadline = Date.now() + waitMs;
    do {
      let timer;
      const candidates = await Promise.race([eligible(message), new Promise(resolve => {
        timer = setTimeout(() => resolve([]), Math.max(0, deadline - Date.now()));
      })]).finally(() => clearTimeout(timer));
      if (candidates.length >= 3) {
        for (let i = candidates.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
        }
        return candidates.slice(0, 3);
      }
      if (Date.now() >= deadline) return [];
      await sleep(Math.min(pollMs, deadline - Date.now()));
    } while (true);
  }
  async function run(operationHash, wire, acknowledge) {
    const message = JSON.parse(wire);
    let record = journal.get(operationHash);
    if (record?.wire && record.wire !== wire) throw new Error('fanout_operation_conflict');
    if (record?.state === 'complete' && fanoutReceipt(record).fanoutComplete) return true;
    record = journal.put({ ...record, operationHash, wire, operation: message, attempts: record?.attempts ?? [], state: 'waiting' });
    // Encode first; each of the three transport requests has its own request ID.
    const encoded = unsafeEncodeApplyOperation(normalizeMessageByOperationType(message, config));
    const envelopes = await Promise.all([0, 1, 2].map(() => networkMessageFactory(wallet, config)
      .buildBroadcastTransactionRequest(generateUUID(), encoded, NETWORK_CAPABILITIES)));
    const chosen = await choose(message);
    if (chosen.length !== 3 || !chosen.every(connected)) {
      journal.put({ ...record, state: 'not_sent', error: 'not_enough_validators' });
      const error = new Error('not_enough_validators'); error.receipts = fanoutReceipt(journal.get(operationHash)); throw error;
    }
    const offset = record.attempts.length, startedAt = new Date().toISOString();
    record = journal.put({ ...record, state: 'sending', error: null, attempts: [...record.attempts,
      ...chosen.map((validator, i) => ({ id: offset + i + 1, operationHash, validator, outcome: 'attempted', startedAt, completedAt: null }))] });
    // Commit ALL three intents before ANY send. A crash leaves unknown delivery,
    // never invented acknowledgments. The caller gets the first durable ACK;
    // all three outcomes still finish and persist independently in the background.
    const results = await Promise.allSettled(chosen.map(async (validator, i) => {
      let outcome = 'unknown', resultCode = null;
      try {
        resultCode = await manager.sendSingleMessage(envelopes[i], validator);
        if (resultCode === ResultCode.OK) outcome = 'acknowledged';
        else if ([ResultCode.TX_ALREADY_EXISTS, ResultCode.OPERATION_ALREADY_COMPLETED].includes(resultCode)) outcome = 'duplicate';
        else if (Number.isInteger(resultCode) && ![ResultCode.TIMEOUT, ResultCode.UNEXPECTED_ERROR, ResultCode.UNSPECIFIED].includes(resultCode)) outcome = 'rejected';
      } catch { /* A lost reply does not prove non-delivery. */ }
      const current = journal.get(operationHash), attempts = [...current.attempts];
      attempts[offset + i] = { ...attempts[offset + i], outcome, resultCode, completedAt: new Date().toISOString() };
      journal.put({ ...current, attempts });
      if (accepted(attempts[offset + i])) acknowledge(true);
    }));
    if (results.some(result => result.status === 'rejected')) throw new Error('fanout_journal_failed_after_send');
    record = journal.put({ ...journal.get(operationHash), state: 'complete' });
    return record.attempts.some(accepted);
  }
  function send(message) {
    const operationHash = message?.[operationToPayload(message?.type)]?.tx;
    if (!KEY.test(operationHash ?? '')) return Promise.reject(new Error('fanout_operation_hash_required'));
    const wire = JSON.stringify(message), prior = active.get(operationHash);
    if (prior) return prior.wire === wire ? prior.task : Promise.reject(new Error('fanout_operation_conflict'));
    let resolve, reject;
    const task = new Promise((yes, no) => { resolve = yes; reject = no; });
    const completion = run(operationHash, wire, resolve).finally(() => active.delete(operationHash));
    // Handle late failures even after task has answered. Keep the active entry
    // until completion so a retry cannot race the two still-running sends.
    completion.then(resolve, reject);
    active.set(operationHash, { wire, task, completion }); return task;
  }
  async function drain() {
    while (active.size) await Promise.allSettled([...active.values()].map(entry => entry.completion));
  }
  function validatorConnectionStatus() {
    const keys = [...new Set(manager.connectedValidators())].filter(key => KEY.test(key));
    return { connected: keys.length, v1Ready: keys.filter(connected).length };
  }
  async function validatorStatus() {
    // Sender-independent capacity; choose() still excludes each operation's sender.
    const version = membershipVersion();
    const allowed = await eligible({});
    // A changing view is not evidence of zero eligible validators. Report an
    // unknown sample and try again on the next tick instead.
    if (version && membershipVersion()?.some((value, i) => value !== version[i])) return null;
    return { ...validatorConnectionStatus(), eligible: allowed.filter(connected).length };
  }
  const fanout = { send, drain, journal, validatorStatus, validatorConnectionStatus,
    eligibleValidators: keys => eligible({ address: wallet.address }, keys, false),
    receipt: hash => fanoutReceipt(journal.get(hash)) };
  network.validatorMessageOrchestrator.send = send;
  network.validatorFanout = fanout;
  return fanout;
}
