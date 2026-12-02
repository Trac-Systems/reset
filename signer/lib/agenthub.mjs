// RESET as an AgentHub app: the wallet is created on first use, so a new player needs no setup at all.
// The hub keeps the data folder (default ~/.reset-signer) when RESET is uninstalled.
//
// Password: a new wallet gets a random password in `agenthub-password` (0600) next to the keystore, unless the
// owner set RESET_SIGNER_PASSWORD through the hub first. A wallet that existed before (made with `init` and your
// own password) keeps that password: set it once with `agent-hub secret set reset RESET_SIGNER_PASSWORD`.
import { constants } from 'node:fs';
import { chmod, link, lstat, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { init } from './keystore.mjs';
import { hexToTrac } from './trac-address.mjs';
import { keystoreAddress } from '../dashboard/index.mjs';

export const PASSWORD_FILE = 'agenthub-password';
export const RUN_DIR = 'agenthub';
export const SECRET_COMMAND = 'agent-hub secret set reset RESET_SIGNER_PASSWORD';

// The keystore code requires a private (0700) folder that is not a symlink.
export async function privateFolder(directory) {
  const dir = resolve(directory);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const st = await lstat(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`${dir} must be a folder, not a link`);
  if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) await chmod(dir, 0o700);
  return dir;
}

async function readPassword(dir) {
  let file;
  try { file = await open(join(dir, PASSWORD_FILE), constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  try {
    const st = await file.stat();
    if (!st.isFile() || st.size > 256 || (process.platform !== 'win32' && (st.mode & 0o077) !== 0)) {
      throw new Error(`${PASSWORD_FILE} must be a small private (0600) file`);
    }
    const value = (await file.readFile('utf8')).trim();
    return value.length >= 12 ? value : undefined;
  } finally { await file.close(); }
}

async function createPassword(dir) {
  const value = randomBytes(32).toString('base64url');
  const temp = join(dir, `${PASSWORD_FILE}.${randomBytes(6).toString('hex')}.tmp`);
  const file = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await file.writeFile(value + '\n'); await file.sync(); } finally { await file.close(); }
  // Two first starts at once (the app and its MCP tools) must end with one password: link() publishes the complete
  // file only if none exists yet, so the first one wins and nobody reads a half-written file.
  try { await link(temp, join(dir, PASSWORD_FILE)); return value; }
  catch (error) { if (error.code !== 'EEXIST') throw error; return readPassword(dir); }
  finally { await rm(temp, { force: true }); }
}

// What the wallet needs, without unlocking it.
export async function walletState(directory, env = process.env) {
  const dir = resolve(directory);
  const address = await keystoreAddress(dir).catch(() => null);
  const file = address ? await readPassword(dir).catch(() => undefined) : undefined;
  const password = file ?? (env.RESET_SIGNER_PASSWORD || undefined);
  const wallet = !address ? 'new' : password ? 'ready' : 'needs-password';
  return { dir, address, trac: address ? hexToTrac(address) : null, wallet, passwordSource: file ? 'file' : password ? 'secret' : null };
}

// Returns the address and the password to unlock with; creates the wallet on first use.
export async function ensureWallet(directory, env = process.env) {
  const dir = await privateFolder(directory);
  let address = await keystoreAddress(dir);
  let created = false;
  if (!address) {
    let password = await readPassword(dir) || env.RESET_SIGNER_PASSWORD || await createPassword(dir);
    try { ({ address } = await init({ directory: dir, password })); created = true; }
    catch (error) { if (error.code !== 'EEXIST') throw error; address = await keystoreAddress(dir); }
    password = undefined;
  }
  const state = await walletState(dir, env);
  return { ...state, created };
}

export async function passwordFor(directory, env = process.env) {
  const dir = resolve(directory);
  const password = await readPassword(dir) ?? (env.RESET_SIGNER_PASSWORD || undefined);
  if (!password) {
    throw new Error(`This RESET wallet was made with your own password. Set it once in a terminal: ${SECRET_COMMAND}`);
  }
  return password;
}

// Small run files for status, stop and the hub's panels (never secrets).
export const runFile = dir => join(dir, RUN_DIR, 'run.json');
export const summaryFile = dir => join(dir, RUN_DIR, 'summary.json');

export async function writeJson(path, value) {
  await mkdir(join(path, '..'), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(value) + '\n', { mode: 0o600 });
  await rename(temp, path);
}

export async function readJson(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch { return null; }
}

export function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}
