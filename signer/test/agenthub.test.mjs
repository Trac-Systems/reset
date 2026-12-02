import test from 'node:test';
import assert from 'node:assert/strict';
import { stat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { init, unlock, wipeWallet } from '../lib/keystore.mjs';
import { ensureWallet, passwordFor, walletState, PASSWORD_FILE, SECRET_COMMAND } from '../lib/agenthub.mjs';
import { startDashboard } from '../dashboard/index.mjs';
import { temp, password } from './helpers.mjs';

const run = promisify(execFile);
const BIN = fileURLToPath(new URL('../bin/reset-agenthub.mjs', import.meta.url));
const cli = async (args, env = {}) => JSON.parse((await run(process.execPath, [BIN, ...args],
  { env: { ...process.env, RESET_SIGNER_PASSWORD: '', ...env } })).stdout);

test('a new player gets a wallet without any setup, unlockable with the private password file', async t => {
  const dir = join(await temp(t), 'wallet');
  assert.equal((await walletState(dir, {})).wallet, 'new');
  const first = await ensureWallet(dir, {});
  assert.equal(first.created, true);
  assert.equal(first.wallet, 'ready');
  assert.match(first.trac, /^trac1/);
  assert.equal((await stat(join(dir, PASSWORD_FILE))).mode & 0o777, 0o600);
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  const again = await ensureWallet(dir, {});
  assert.equal(again.created, false);
  assert.equal(again.address, first.address);
  const wallet = await unlock({ directory: dir, password: await passwordFor(dir, {}) });
  wipeWallet(wallet);
});

test('two first starts at once end with one wallet and one password', async t => {
  const dir = join(await temp(t), 'wallet');
  const [a, b] = await Promise.all([ensureWallet(dir, {}), ensureWallet(dir, {})]);
  assert.equal(a.address, b.address);
  wipeWallet(await unlock({ directory: dir, password: await passwordFor(dir, {}) }));
});

test('a wallet made before with its own password is kept and asks for that password once', async t => {
  const dir = await temp(t);
  const { address } = await init({ directory: dir, password });
  const state = await ensureWallet(dir, {});
  assert.equal(state.address, address);
  assert.equal(state.wallet, 'needs-password');
  await assert.rejects(stat(join(dir, PASSWORD_FILE)), { code: 'ENOENT' });
  await assert.rejects(passwordFor(dir, {}), new RegExp(SECRET_COMMAND));
  assert.equal((await walletState(dir, { RESET_SIGNER_PASSWORD: password })).wallet, 'ready');
  wipeWallet(await unlock({ directory: dir, password: await passwordFor(dir, { RESET_SIGNER_PASSWORD: password }) }));
});

test('a password set through the hub before the first start is used for the new wallet', async t => {
  const dir = join(await temp(t), 'wallet');
  const env = { RESET_SIGNER_PASSWORD: password };
  await ensureWallet(dir, env);
  await assert.rejects(stat(join(dir, PASSWORD_FILE)), { code: 'ENOENT' });
  wipeWallet(await unlock({ directory: dir, password }));
});

test('the dashboard can be framed only by a loopback AgentHub page', async t => {
  const dir = await temp(t);
  const options = { port: 0, directory: dir, address: 'a1'.repeat(32), gateway: 'http://127.0.0.1:9', interval: 60000 };
  const plain = await startDashboard(options);
  t.after(() => plain.close());
  const framed = await startDashboard({ ...options, frameAncestor: 'http://127.0.0.1:7777' });
  t.after(() => framed.close());
  const a = await fetch(plain.url), b = await fetch(framed.url);
  assert.equal(a.headers.get('x-frame-options'), 'DENY');
  assert.match(a.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(b.headers.get('x-frame-options'), null);
  assert.match(b.headers.get('content-security-policy'), /frame-ancestors http:\/\/127\.0\.0\.1:7777(;|$)/);
  await assert.rejects(startDashboard({ ...options, frameAncestor: 'https://example.com' }), /loopback/);
});

test('hub commands: wallet, key info, start, status, health and stop', async t => {
  const data = join(await temp(t), 'wallet');
  const wallet = await cli(['wallet', '--data', data]);
  assert.equal(wallet.created, true);
  assert.deepEqual(await cli(['key', 'info', '--data', data]), { address: wallet.trac, publicKey: wallet.address });
  const child = execFile(process.execPath, [BIN, 'start', '--data', data, '--port', '0'],
    { env: { ...process.env, RESET_GATEWAY_URL: 'http://127.0.0.1:9' } });
  t.after(() => child.kill('SIGKILL'));
  let status;
  for (let i = 0; i < 100; i++) {
    status = await cli(['status', '--data', data]);
    if (status.running) break;
    await new Promise(ok => setTimeout(ok, 100));
  }
  assert.equal(status.running, true);
  assert.equal(status.wallet, 'ready');
  assert.match(status.dashboard.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.deepEqual(await cli(['health', '--data', data]), { running: true });
  const exited = new Promise(ok => child.once('exit', ok));
  assert.deepEqual(await cli(['stop', '--data', data]), { stopped: true, running: false });
  await exited;
  assert.equal((await cli(['status', '--data', data])).running, false);
  assert.doesNotMatch(await readFile(join(data, 'agenthub', 'summary.json'), 'utf8'), /password|mnemonic/i);
});
