import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Wallet from 'trac-wallet';
import { createConfig, ENV } from 'trac-msb/src/config/env.js';
import { OperationType, ResultCode } from 'trac-msb/src/utils/constants.js';
import { fanOutValidatorSends } from '../../runtime/fanout.js';

export const h = n => n.toString(16).padStart(64, '0');
export const wallet = new Wallet(); await wallet.ready; await wallet.generateKeyPair();
export const config = createConfig(ENV.MAINNET, { enableWallet: true, enableInteractiveMode: false });
export function operation(tx = h(99)) {
  return { type: OperationType.TX, address: wallet.address,
    txo: { tx, txv: h(2), iw: h(3), in: h(4), ch: h(5), is: 'ab'.repeat(64), bs: h(6), mbs: h(7) } };
}
export function fakeNetwork(t, { validators = [h(10), h(11), h(12)], answer = async () => ResultCode.OK,
  journalPath, waitMs = 20, pollMs = 2, state: stateOverrides = {} } = {}) {
  let dir;
  if (!journalPath) {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reset-fanout-'));
    journalPath = path.join(dir, 'fanout.jsonl');
  }
  const sent = [];
  const session = { preferredProtocol: 'v1', sendHealthCheck: async () => ResultCode.OK };
  const manager = { connectedValidators: () => [...validators], getConnection: () => ({ protocolSession: session }),
    sendSingleMessage: async (message, validator) => { sent.push({ message, validator }); return answer(validator, message); } };
  const network = { validatorConnectionManager: manager, validatorMessageOrchestrator: { send() { throw new Error('unwrapped send'); } } };
  const state = { base: { view: { core: { signedLength: 10, fork: 0 } }, system: { core: { length: 10, fork: 0 } } },
    getNodeEntry: async () => ({ isWriter: true, isIndexer: false }), ...stateOverrides };
  const fanout = fanOutValidatorSends(network, { config, state, wallet, journalPath, waitMs, pollMs });
  t?.after(async () => { await fanout.drain(); if (dir) fs.rmSync(dir, { recursive: true, force: true }); });
  return { network, manager, fanout, sent, validators, journalPath, session, state };
}
