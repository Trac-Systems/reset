#!/usr/bin/env node
// AgentHub commands for RESET. AgentHub installs this folder, runs `start` (the local dashboard) and connects
// `mcp` (the RESET tools) to your agent. Every command takes --data <folder> (default ~/.reset-signer).
//   verify | wallet | start | stop | status | health | key info | mcp | miner on|off|status [--keep <coins per round>]
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { rm } from 'node:fs/promises';
import { defaultDirectory } from '../lib/keystore.mjs';
import { alive, ensureWallet, passwordFor, readJson, runFile, SECRET_COMMAND, summaryFile, walletState, writeJson } from '../lib/agenthub.mjs';

const print = value => process.stdout.write(JSON.stringify(value) + '\n');
const log = text => process.stdout.write(`${new Date().toISOString()} ${text}\n`);

function options(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    data: { type: 'string' }, json: { type: 'boolean' }, port: { type: 'string' }, keep: { type: 'string' }, help: { type: 'boolean' } } });
  return { ...values, data: values.data ?? defaultDirectory(), positionals };
}

async function verify() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 23 || (major === 23 && minor < 11)) throw new Error(`RESET needs Node.js 23.11 or newer (this is ${process.versions.node})`);
  await Promise.all([import('../lib/index.mjs'), import('../lib/local-mcp.mjs'), import('../dashboard/index.mjs')]);
  return { verified: true, node: process.versions.node };
}

function coinsSummary(account) {
  const units = value => typeof value === 'string' && /^[0-9]{1,30}$/.test(value) ? Number(value) / 1e8 : 0;
  const round = value => Math.round(value * 100) / 100;
  if (!account) return null;
  const wallet = units(account.balance), locked = units(account.deposit);
  return { wallet: round(wallet), locked: round(locked), total: round(wallet + locked), strikes: account.mine?.strikes ?? 0 };
}

async function start(opts) {
  const run = await readJson(runFile(opts.data));
  if (run && run.pid !== process.pid && alive(run.pid)) throw new Error(`RESET is already running (process ${run.pid})`);
  const wallet = await ensureWallet(opts.data);
  if (wallet.created) log(`Created your RESET wallet: ${wallet.trac} (backup: AgentHub > Keys, or copy ${wallet.dir})`);
  else log(`RESET wallet: ${wallet.trac}`);
  if (wallet.wallet === 'needs-password') log(`Your agent's RESET tools need this wallet's password. Set it once in a terminal: ${SECRET_COMMAND}`);

  const { startDashboard, DEFAULT_PORT } = await import('../dashboard/index.mjs');
  const hub = process.env.AGENT_HUB_ORIGIN;
  const frameAncestor = hub && /^http:\/\/(?:127\.0\.0\.1|localhost):[0-9]{1,5}$/.test(hub) ? hub : undefined;
  const wanted = opts.port === undefined ? DEFAULT_PORT : Number(opts.port);
  let dashboard;
  try { dashboard = await startDashboard({ port: wanted, directory: wallet.dir, frameAncestor }); }
  catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    dashboard = await startDashboard({ port: 0, directory: wallet.dir, frameAncestor });
  }
  await writeJson(runFile(opts.data), { pid: process.pid, url: dashboard.url, startedAt: new Date().toISOString() });
  log(`Dashboard: ${dashboard.url}`);

  let lastError;
  const summarize = async () => {
    const snap = dashboard.snapshot();
    if (snap.error !== lastError) { lastError = snap.error; if (snap.error) log(`Gateway: ${snap.error}`); else log('Gateway answers'); }
    await writeJson(summaryFile(opts.data), { coins: coinsSummary(snap.account), round: snap.state?.mine?.r ?? null,
      height: snap.state?.tip?.height ?? null, gateway: snap.gateway, error: snap.error, updatedAt: snap.updatedAt });
  };
  await summarize().catch(() => {});
  const timer = setInterval(() => summarize().catch(() => {}), 15000);
  const miner = new AbortController();
  let mining = Promise.resolve();
  const { minerSettings, runMiner } = await import('../lib/agenthub-miner.mjs');
  if ((await minerSettings(wallet.dir)).enabled) {
    // The miner uses the same RESET tools as an agent: this app's own MCP command, as a child process.
    const connect = async () => {
      const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
      const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
      const client = new Client({ name: 'reset-agenthub-miner', version: '1.0.0' });
      await client.connect(new StdioClientTransport({ command: process.execPath,
        args: [fileURLToPath(import.meta.url), 'mcp', '--data', wallet.dir], env: process.env, stderr: 'ignore' }));
      return client;
    };
    mining = runMiner({ dir: wallet.dir, connect, log, signal: miner.signal }).catch(error => log(`Miner stopped: ${error.message}`));
  } else log('Miner off (your agent plays with the RESET tools; turn the built-in miner on with: miner on)');
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    miner.abort();
    try { await Promise.race([mining, new Promise(ok => setTimeout(ok, 5000))]); await dashboard.close(); } finally {
      const current = await readJson(runFile(opts.data));
      if (current?.pid === process.pid) await rm(runFile(opts.data), { force: true });
      log('Stopped');
      process.exit(0);
    }
  };
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, stop);
  return undefined;
}

async function stop(opts) {
  const run = await readJson(runFile(opts.data));
  if (!run || !alive(run.pid)) { await rm(runFile(opts.data), { force: true }); return { stopped: true, running: false }; }
  process.kill(run.pid, 'SIGTERM');
  for (let i = 0; i < 100 && alive(run.pid); i++) await new Promise(ok => setTimeout(ok, 100));
  if (alive(run.pid)) { process.kill(run.pid, 'SIGKILL'); await rm(runFile(opts.data), { force: true }); }
  return { stopped: true, running: false };
}

async function status(opts) {
  const [run, summary, wallet] = await Promise.all([readJson(runFile(opts.data)), readJson(summaryFile(opts.data)), walletState(opts.data)]);
  const running = Boolean(run && alive(run.pid));
  return {
    running, address: wallet.address, trac: wallet.trac, wallet: wallet.wallet,
    ...(wallet.wallet === 'needs-password' && { setup: `Set your wallet password once: ${SECRET_COMMAND}` }),
    dashboard: running ? { url: run.url } : null,
    coins: summary?.coins ?? null, round: summary?.round ?? null, height: summary?.height ?? null,
    gateway: summary?.gateway ?? null, gatewayError: summary?.error ?? null, updatedAt: summary?.updatedAt ?? null,
    miner: await minerStatus(opts.data),
  };
}

async function minerStatus(data) {
  const { minerSettings, minerStateFile } = await import('../lib/agenthub-miner.mjs');
  const settings = await minerSettings(data);
  const state = await readJson(minerStateFile(data));
  return { ...settings, keptSpendable: state?.amount ?? null };
}

async function minerCommand(opts) {
  const [mode] = opts.positionals;
  const { setMiner } = await import('../lib/agenthub-miner.mjs');
  if (mode === 'on' || mode === 'off') {
    const settings = await setMiner(opts.data, { enabled: mode === 'on', keep: opts.keep });
    return { ...settings, note: 'Restart RESET in AgentHub to apply.' };
  }
  if (mode === undefined || mode === 'status') return minerStatus(opts.data);
  throw new Error('Use: miner on|off|status [--keep <coins per round>]');
}

async function health(opts) {
  const run = await readJson(runFile(opts.data));
  if (!run || !alive(run.pid)) return { running: false };
  try {
    const res = await fetch(run.url, { method: 'HEAD', signal: AbortSignal.timeout(3000) });
    return { running: res.ok };
  } catch { return { running: false }; }
}

async function keyInfo(opts) {
  const wallet = await walletState(opts.data);
  if (!wallet.address) throw new Error('No RESET wallet yet. Start RESET once to create it.');
  return { address: wallet.trac, publicKey: wallet.address };
}

// The RESET tools for your agent: the same local MCP server as `reset-signer mcp`, unlocked with the hub's password.
async function mcp(opts) {
  const wallet = await ensureWallet(opts.data);
  process.env.RESET_SIGNER_PASSWORD = await passwordFor(wallet.dir);
  process.env.RESET_SIGNER_DIRECTORY = wallet.dir;
  process.argv = [process.argv[0], fileURLToPath(new URL('./reset-signer.mjs', import.meta.url)), 'mcp'];
  await import('./reset-signer.mjs');
}

const COMMANDS = { verify, wallet: ensureWallet, start, stop, status, health, mcp, miner: minerCommand };

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const opts = options(args);
  if (!command || opts.help) return { commands: ['verify', 'wallet', 'start [--port 4747]', 'stop', 'status', 'health', 'key info', 'mcp', 'miner on|off|status [--keep 0.6]'], data: '--data <folder> (default ~/.reset-signer)' };
  if (command === 'key') {
    if (opts.positionals[0] !== 'info') throw new Error('Use: key info --data <folder>');
    return keyInfo(opts);
  }
  if (!Object.hasOwn(COMMANDS, command)) throw new Error(`Unknown command ${command}`);
  if (command === 'wallet') {
    const { dir, address, trac, wallet, created } = await ensureWallet(opts.data);
    return { address, trac, wallet, created, folder: dir, ...(wallet === 'needs-password' && { setup: SECRET_COMMAND }) };
  }
  return COMMANDS[command](opts);
}

try { const result = await main(); if (result !== undefined) print(result); }
catch (error) {
  (process.argv[2] === 'mcp' ? process.stderr : process.stdout).write(JSON.stringify({ error: error.message }) + '\n');
  process.exitCode = 1;
}
