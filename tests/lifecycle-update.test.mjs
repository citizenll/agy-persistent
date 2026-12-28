import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { collectPackage, decodePackage, encodePackage, releaseName, sha256 } from '../lib/package.mjs';
import { installPlugin, installationPaths, uninstallPlugin, updateInstalledComponentSettings } from '../lib/lifecycle.mjs';
import { createSettingsStore } from '../lib/settings.mjs';
import { setPersistentSession } from '../lib/persistent-mode.mjs';
import { runUpdateJob } from '../lib/update-manager.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function withTempHome(fn) {
  const home = mkdtempSync(join(tmpdir(), 'agy-persistent-lifecycle-'));
  return Promise.resolve()
    .then(() => fn(home))
    .finally(() => rmSync(home, { recursive: true, force: true }));
}

function buildMutatedBundle(version) {
  const base = collectPackage(REPO_ROOT);
  const files = base.files.map(entry => {
    if (entry.path === 'package.json' || entry.path === 'plugin.json') {
      const obj = JSON.parse(Buffer.from(entry.data, 'base64').toString('utf8'));
      obj.version = version;
      const bytes = Buffer.from(JSON.stringify(obj, null, 2) + '\n', 'utf8');
      return { path: entry.path, sha256: sha256(bytes), data: bytes.toString('base64') };
    }
    if (entry.path === 'sidecars/persistent/sidecar.json') {
      const obj = JSON.parse(Buffer.from(entry.data, 'base64').toString('utf8'));
      obj.env.AGY_PERSISTENT_VERSION = version;
      const bytes = Buffer.from(JSON.stringify(obj, null, 2) + '\n', 'utf8');
      return { path: entry.path, sha256: sha256(bytes), data: bytes.toString('base64') };
    }
    return entry;
  });
  return { ...base, version, files };
}

test('collectPackage, encodePackage, and decodePackage roundtrip cleanly', () => {
  const pkg = collectPackage(REPO_ROOT);
  assert.equal(pkg.id, 'agy-persistent');
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  const encoded = encodePackage(pkg);
  const decoded = decodePackage(encoded, pkg.version);
  assert.equal(decoded.version, pkg.version);
  assert.equal(decoded.files.length, pkg.files.length);
});

test('installPlugin dynamically syncs hooks.json on session toggle and coexists with agy-powertools on uninstall', () => withTempHome(async home => {
  const paths = installationPaths(home);
  // Simulate sibling agy-powertools already installed in ~/.gemini/config/config.json & plugins/
  const ptDir = join(paths.root, 'config', 'plugins', 'agy-powertools');
  mkdirSync(ptDir, { recursive: true });
  writeFileSync(join(ptDir, 'plugin.json'), JSON.stringify({ name: 'agy-powertools', version: '2.20.25' }));
  mkdirSync(dirname(paths.config), { recursive: true });
  writeFileSync(paths.config, JSON.stringify({ plugins: { 'agy-powertools': { enabled: true } } }, null, 2));

  const res = await installPlugin({
    source: REPO_ROOT,
    home,
    stop: async () => {}
  });
  assert.match(res.version, /^\d+\.\d+\.\d+$/);
  assert.equal(existsSync(join(paths.installed, 'plugin.json')), true);

  // With 0 active persistent sessions, optional hooks.json is NOT written to disk (zero idle subprocess overhead!)
  assert.equal(existsSync(join(paths.installed, 'hooks.json')), false);

  // Enable a persistent session -> updateInstalledComponentSettings materializes hooks.json onto disk!
  const settings = createSettingsStore(paths.data);
  setPersistentSession(paths.data, 'conv-active-1', true);
  await updateInstalledComponentSettings({ home, pluginDir: paths.installed, dataDir: paths.data }, settings, () => settings.get());
  assert.equal(existsSync(join(paths.installed, 'hooks.json')), true);

  // Disable the persistent session -> hooks.json is cleanly unlinked again!
  setPersistentSession(paths.data, 'conv-active-1', false);
  await updateInstalledComponentSettings({ home, pluginDir: paths.installed, dataDir: paths.data }, settings, () => settings.get());
  assert.equal(existsSync(join(paths.installed, 'hooks.json')), false);

  // Uninstall agy-persistent -> sibling agy-powertools remains completely untouched!
  const unRes = await uninstallPlugin({ home, purge: true, stop: async () => {} });
  assert.equal(unRes.removed, true);
  assert.equal(existsSync(paths.installed), false);
  assert.equal(existsSync(join(ptDir, 'plugin.json')), true);
  const cfgAfter = JSON.parse(readFileSync(paths.config, 'utf8'));
  assert.equal(cfgAfter.plugins['agy-powertools']?.enabled, true);
  assert.equal(cfgAfter.plugins['agy-persistent'], undefined);
}));

test('runUpdateJob performs SHA-256 verified hot-update to v1.1.0 and automatically rolls back on verification failure', () => withTempHome(async home => {
  const paths = installationPaths(home);
  await installPlugin({ source: REPO_ROOT, home, stop: async () => {} });

  // 1. Hot-update 1.0.0 -> 1.1.0
  const bundle110 = buildMutatedBundle('1.1.0');
  const bytes110 = encodePackage(bundle110);
  const digest110 = sha256(bytes110);
  const assetName110 = releaseName('1.1.0');
  const job110 = join(paths.data, 'jobs', 'job-110');
  mkdirSync(job110, { recursive: true });

  const mockFetcher110 = async url => ({
    ok: true,
    status: 200,
    url,
    body: Readable.from([bytes110])
  });

  const updated = await runUpdateJob({
    format: 1,
    home,
    expectedRoot: paths.root,
    expectedAppRoot: join(paths.root, 'antigravity'),
    version: '1.1.0',
    asset: {
      name: assetName110,
      url: `https://github.com/citizenll/agy-persistent/releases/download/v1.1.0/${assetName110}`,
      sha256: digest110
    },
    job: job110
  }, {
    fetcher: mockFetcher110,
    verify: async ({ version }) => { assert.equal(version, '1.1.0'); }
  });

  assert.equal(updated.version, '1.1.0');
  assert.equal(JSON.parse(readFileSync(join(paths.installed, 'plugin.json'), 'utf8')).version, '1.1.0');

  // 2. Failing verification on 1.2.0 rolls back cleanly to 1.1.0!
  const bundle120 = buildMutatedBundle('1.2.0');
  const bytes120 = encodePackage(bundle120);
  const digest120 = sha256(bytes120);
  const assetName120 = releaseName('1.2.0');
  const job120 = join(paths.data, 'jobs', 'job-120');
  mkdirSync(job120, { recursive: true });

  await assert.rejects(
    runUpdateJob({
      format: 1,
      home,
      expectedRoot: paths.root,
      expectedAppRoot: join(paths.root, 'antigravity'),
      version: '1.2.0',
      asset: {
        name: assetName120,
        url: `https://github.com/citizenll/agy-persistent/releases/download/v1.2.0/${assetName120}`,
        sha256: digest120
      },
      job: job120
    }, {
      fetcher: async url => ({ ok: true, status: 200, url, body: Readable.from([bytes120]) }),
      verify: async () => { throw new Error('Simulated new sidecar crash'); }
    }),
    err => err.rolledBack === true && /Simulated new sidecar crash/.test(err.message)
  );

  // Installed version MUST be rolled back to 1.1.0!
  assert.equal(JSON.parse(readFileSync(join(paths.installed, 'plugin.json'), 'utf8')).version, '1.1.0');
}));

test('installPlugin with registerConfig: false preserves config.json untouched and auto-materializes hooks.json when migrating legacy sessions', () => withTempHome(async home => {
  const paths = installationPaths(home);
  mkdirSync(dirname(paths.config), { recursive: true });
  const originalConfigText = JSON.stringify({ userSettings: { theme: 'dark' } }, null, 2) + '\n';
  writeFileSync(paths.config, originalConfigText);

  // Seed legacy agy-powertools persistent session
  const legacyDataDir = join(paths.root, 'antigravity', 'plugin_data', 'agy-powertools');
  mkdirSync(legacyDataDir, { recursive: true });
  setPersistentSession(legacyDataDir, 'conv-migrated-live', true);

  const res = await installPlugin({
    source: REPO_ROOT,
    home,
    registerConfig: false,
    stop: async () => {}
  });
  assert.equal(res.configRegistered, false);
  assert.equal(readFileSync(paths.config, 'utf8'), originalConfigText, 'config.json must remain byte-for-byte untouched');
  assert.equal(existsSync(join(paths.installed, 'hooks.json')), true, 'hooks.json must auto-enable for migrated active session');
}));
