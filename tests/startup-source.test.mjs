import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const indexSource = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
const packageJson = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const packageLock = JSON.parse(fs.readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));

test('startup passes the persisted MSB wallet into MainSettlementBus', () => {
  assert.match(indexSource, /const msbWallet = await loadOrCreateWallet\(msbConfig\.keyPairPath, walletOptions\);/);
  assert.match(indexSource, /new MainSettlementBus\(msbConfig, msbWallet\)/);
  assert.doesNotMatch(indexSource, /new MainSettlementBus\(msbConfig\);/);
});

test('gateway alone exposes message/transaction APIs; sample timer is detached', () => {
  assert.match(indexSource, /const gatewayEnabled = parseBool\(flags.gateway, false\);/);
  assert.match(indexSource, /apiMsgExposed: gatewayEnabled/);
  assert.match(indexSource, /apiTxExposed: gatewayEnabled/);
  assert.doesNotMatch(indexSource, /Timer|timerEnabled/);
});

test('startup awaits sidechannel and owns the service lifetime', () => {
  assert.match(indexSource, /globalThis\.Bare\?\.argv/);
  assert.match(indexSource, /toArgMap\(bareArgv\.slice/);
  assert.match(indexSource, /await sidechannel\.start\(\);/);
  assert.doesNotMatch(indexSource, /sidechannel\s*\.\s*start\(\)\s*\.\s*then/);
  assert.match(indexSource, /const lifetime = new Promise/);
  assert.match(indexSource, /Pear\.teardown\(shutdown\)/);
  assert.match(indexSource, /await peer\.close\?\.\(\);/);
  assert.match(indexSource, /await msb\.close\?\.\(\);/);
  assert.match(indexSource, /await lifetime;/);
});

test('intercom depends on pinned trac-peer and patched released trac-msb', () => {
  assert.equal(packageJson.dependencies['hyperschema'], '1.17.1');
  assert.equal(packageJson.dependencies['trac-peer'], 'github:Trac-Systems/trac-peer#7c1bebbd52c72ab4dd1c7d98f2abb540046f8ab1');
  assert.equal(packageJson.dependencies['trac-msb'], 'github:Trac-Systems/main_settlement_bus#9e8f33d40cbc3cc66fdbb640fc93d0483f23c598');
  assert.equal(packageJson.overrides['trac-msb'], '$trac-msb');
  assert.equal(packageLock.packages['node_modules/trac-msb'].version, '0.2.34');
  assert.equal(packageLock.packages['node_modules/trac-peer'].version, '0.5.4');
  assert.equal(packageLock.packages['node_modules/hyperschema'].version, '1.17.1');
  assert.equal(
    packageLock.packages['node_modules/trac-peer'].resolved,
    'git+ssh://git@github.com/Trac-Systems/trac-peer.git#7c1bebbd52c72ab4dd1c7d98f2abb540046f8ab1'
  );
  assert.equal(
    packageLock.packages['node_modules/trac-msb'].resolved,
    'git+ssh://git@github.com/Trac-Systems/main_settlement_bus.git#9e8f33d40cbc3cc66fdbb640fc93d0483f23c598'
  );
});

test('the tree resolves one hyperdht, at or past the null node-id guard', () => {
  // hyperdht 6.29.4 gated its persistent request dispatcher on the node id
  // (holepunchto/hyperdht#242). Before that, an inbound UNANNOUNCE arriving while
  // the node was ephemeral reached `onunannounce` with a null `dht.id`, which
  // sodium dereferences in C — a long-running peer aborted every few days.
  //
  // trac-peer pins its own MSB sha. Root overrides must keep both packages on
  // one MSB and one HyperDHT, without editing either upstream package.
  assert.equal(packageJson.dependencies.hyperdht, '6.29.6');
  assert.equal(packageJson.overrides.hyperdht, '$hyperdht');
  assert.equal(packageLock.packages['node_modules/hyperdht'].version, '6.29.6');
  const nested = Object.keys(packageLock.packages).filter(
    (key) => key !== 'node_modules/hyperdht' && key.endsWith('/hyperdht')
  );
  assert.deepEqual(nested, [], `hyperdht must resolve to a single copy, found: ${nested.join(', ')}`);
  const buses = Object.keys(packageLock.packages).filter((key) => key.endsWith('/trac-msb'));
  assert.deepEqual(buses, ['node_modules/trac-msb'],
    `trac-msb must resolve to a single copy, found: ${buses.join(', ')}`);
});
