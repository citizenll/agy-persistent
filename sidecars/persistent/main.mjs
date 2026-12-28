import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startPersistentHost } from '../../lib/cdp-host.mjs';
import { serveRuntime } from '../../lib/runtime-control.mjs';
import {
  installationPaths,
  repairInstalledPersistentHook,
  markHostManagedSidecar,
  inspectPendingInstallRecovery
} from '../../lib/lifecycle.mjs';
import { createSettingsStore } from '../../lib/settings.mjs';
import { configureLaunchers, isRemoteSshEnvironment } from '../../lib/launcher.mjs';
import { checkForUpdates, createUpdateCheckStore, isSameMajorVersion } from '../../lib/updates.mjs';
import { startUpdate, updateStatus } from '../../lib/update-manager.mjs';
import { PACKAGE_ID } from '../../lib/package.mjs';

const PLUGIN_VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

function readOnDiskInstalledVersion(installDir) {
  let pluginVersion = null;
  let packageVersion = null;
  try {
    const parsed = JSON.parse(readFileSync(join(installDir, 'plugin.json'), 'utf8'));
    if (typeof parsed?.version === 'string' && parsed.version) pluginVersion = parsed.version;
  } catch {}
  try {
    const parsed = JSON.parse(readFileSync(join(installDir, 'package.json'), 'utf8'));
    if (typeof parsed?.version === 'string' && parsed.version) packageVersion = parsed.version;
  } catch {}
  if (pluginVersion && packageVersion && pluginVersion !== packageVersion) return null;
  return pluginVersion || packageVersion;
}

function isPluginEnabledInConfig(configPath) {
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
    return parsed?.plugins?.[PACKAGE_ID]?.enabled === true;
  } catch {
    return false;
  }
}

export async function waitForStartupInstallRecovery(paths, {
  loadedVersion = PLUGIN_VERSION,
  timeoutMs = 4000,
  pollIntervalMs = 100,
  inspectRecovery = inspectPendingInstallRecovery,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = Date.now
} = {}) {
  const deadline = now() + timeoutMs;
  while (now() < deadline && inspectRecovery(paths).needsRollback) {
    await sleep(pollIntervalMs);
  }
  const stillPending = inspectRecovery(paths).needsRollback;
  if (!isPluginEnabledInConfig(paths.config)) {
    return { shouldExit: true, reason: 'disabled', stillPending };
  }
  const diskVersion = readOnDiskInstalledVersion(paths.installed);
  if (!diskVersion || diskVersion !== loadedVersion) {
    return { shouldExit: true, reason: 'version-mismatch', diskVersion, loadedVersion, stillPending };
  }
  return { shouldExit: false, reason: 'ok', diskVersion, loadedVersion, stillPending };
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  const norm = p => {
    let resolved = p;
    try { resolved = realpathSync(p); } catch {}
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return norm(fileURLToPath(import.meta.url)) === norm(process.argv[1]);
})();

if (isDirectRun) {
  const paths = installationPaths();
  markHostManagedSidecar(true);

  let recoveryScheduled = false;
  await updateStatus(paths.home, '', undefined, {
    onRecoveryScheduled: () => { recoveryScheduled = true; }
  });
  if (recoveryScheduled) {
    const recoveryCheck = await waitForStartupInstallRecovery(paths, { loadedVersion: PLUGIN_VERSION });
    if (recoveryCheck.shouldExit) process.exit(0);
  }

  const repairHook = attempts => {
    try {
      const result = repairInstalledPersistentHook({ installDir: fileURLToPath(new URL('../../', import.meta.url)) });
      if (result.reason === 'busy' && attempts > 0) setTimeout(() => repairHook(attempts - 1), 5000).unref();
    } catch {}
  };
  repairHook(12);

  const settings = createSettingsStore(paths.data);
  const remoteSsh = isRemoteSshEnvironment();
  const updateChecks = createUpdateCheckStore(paths.data, {
    check: opts => checkForUpdates({ ...opts })
  });
  updateChecks.setChannel(settings.get().updateChannel);

  let shortcutsHealed = false;
  const healLaunchersOnce = () => {
    if (shortcutsHealed || remoteSsh) return;
    shortcutsHealed = true;
    setTimeout(() => {
      if (settings.get().enabled === false) return;
      try { configureLaunchers({ home: paths.home, dataDir: paths.data }); } catch {}
    }, 0).unref?.();
  };

  let deferredAutoUpdateTimer = null;
  const clearDeferredAutoUpdate = () => {
    if (deferredAutoUpdateTimer) {
      clearTimeout(deferredAutoUpdateTimer);
      deferredAutoUpdateTimer = null;
    }
  };

  const tryAutoInstallRelease = release => {
    const cur = settings.get();
    if (
      remoteSsh ||
      shuttingDown ||
      cur.enabled === false ||
      cur.autoInstallUpdates === false ||
      release?.status !== 'available' ||
      !release.canInstall ||
      !isSameMajorVersion(PLUGIN_VERSION, release.version)
    ) {
      clearDeferredAutoUpdate();
      return;
    }
    void startUpdate({
      currentVersion: PLUGIN_VERSION,
      expectedVersion: release.version,
      channel: cur.updateChannel,
      home: paths.home,
      automatic: true
    }).then(res => {
      if (res?.status === 'skipped' && res.reason === 'persistent-turn-active' && !shuttingDown) {
        clearDeferredAutoUpdate();
        deferredAutoUpdateTimer = setTimeout(() => {
          deferredAutoUpdateTimer = null;
          tryAutoInstallRelease(release);
        }, 60_000);
        deferredAutoUpdateTimer.unref?.();
      }
    }).catch(() => {});
  };

  const handleCheckUpdate = async ({ force = false } = {}) => {
    const cur = settings.get();
    const res = await updateChecks.check({ currentVersion: PLUGIN_VERSION, force, channel: cur.updateChannel });
    tryAutoInstallRelease(res);
    return res;
  };

  const stopHost = startPersistentHost({
    version: PLUGIN_VERSION,
    home: paths.home,
    pluginDir: paths.installed,
    dataDir: paths.data,
    settings,
    updateChecks,
    onCheckUpdate: handleCheckUpdate,
    onInstallUpdate: ({ version: expectedVersion } = {}) =>
      startUpdate({
        currentVersion: PLUGIN_VERSION,
        expectedVersion,
        channel: settings.get().updateChannel,
        home: paths.home,
        automatic: false
      }),
    onUpdateStatus: () => updateStatus(paths.home, PLUGIN_VERSION),
    onMissingDebugPort: healLaunchersOnce
  });

  // Background auto-update check (initial delayed check + every 6 hours)
  let autoUpdateTimer = null;
  if (!remoteSsh) {
    const runScheduledCheck = () => {
      const cur = settings.get();
      if (cur.enabled === false || cur.autoCheckUpdates === false) return;
      void handleCheckUpdate({ force: false }).catch(() => {});
    };
    setTimeout(runScheduledCheck, 15_000).unref?.();
    autoUpdateTimer = setInterval(runScheduledCheck, 6 * 60 * 60 * 1000);
    autoUpdateTimer.unref?.();
  }

  let shuttingDown = false;
  const shutdownAll = async opts => {
    shuttingDown = true;
    if (autoUpdateTimer) clearInterval(autoUpdateTimer);
    clearDeferredAutoUpdate();
    await stopHost(opts);
  };

  const closeRuntime = await serveRuntime({
    directory: join(paths.data, 'runtime'),
    version: PLUGIN_VERSION,
    stop: shutdownAll,
    health: () => stopHost.health()
  });

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      try {
        await shutdownAll();
        await closeRuntime();
      } finally {
        process.exit(0);
      }
    });
  }
}
