import {
  chmodSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  readdirSync,
  lstatSync,
  statSync,
  realpathSync,
  unlinkSync,
  openSync,
  closeSync,
  fstatSync,
  linkSync,
  rmdirSync
} from 'node:fs';
import { join, resolve, relative, dirname, basename, isAbsolute, sep, posix, win32 } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { collectPackage, validatePackage, writePackage, sha256, safePackagePath, optionalComponentSetting, PACKAGE_ID } from './package.mjs';
import { atomicWriteFile, atomicWriteJson, syncWaitMs } from './atomic-fs.mjs';
import { createSettingsStore } from './settings.mjs';
import { hasActivePersistentSessions, migrateLegacyPowertoolsSessions } from './persistent-mode.mjs';
import { runtimeRecords, stopRuntimes } from './runtime-control.mjs';
import { configureLaunchers, restoreLaunchers, resolveAntigravityExecutable } from './launcher.mjs';

function pathsAt(home, root) {
  return {
    home,
    root,
    config: join(root, 'config', 'config.json'),
    installed: join(root, 'config', 'plugins', PACKAGE_ID),
    data: join(root, 'antigravity', 'plugin_data', PACKAGE_ID),
    sidecars: join(root, 'antigravity', 'sidecar_data', PACKAGE_ID),
    brain: join(root, 'antigravity', 'brain')
  };
}

export function installationPaths(home = homedir()) {
  const cleanHome = resolve(home);
  return pathsAt(cleanHome, join(cleanHome, '.gemini'));
}

function safeLstat(targetPath) {
  try { return lstatSync(targetPath); }
  catch (error) { if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null; throw error; }
}

function resolveAllowedRootLink(resolvedRoot) {
  let realRoot;
  try { realRoot = realpathSync.native(resolvedRoot); } catch { throw Error('目标目录符号链接无效'); }
  if (!statSync(realRoot).isDirectory()) throw Error('目标目录符号链接必须指向文件夹');
  if (resolve(dirname(realRoot)) === resolve(realRoot)) throw Error('目标目录符号链接不能指向根目录');
  return realRoot;
}

function containsPath(root, target) {
  const rel = relative(root, target);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

function directoryIdentity(targetPath) {
  const stat = lstatSync(targetPath, { bigint: true, throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw Error('目标必须是物理目录');
  return stat ? `${stat.dev}:${stat.ino}` : null;
}

export function maintenancePaths(home = homedir(), { allowRootLink = true } = {}) {
  const requestedHome = resolve(home);
  const resolveEntry = targetPath => {
    if (!safeLstat(targetPath)?.isSymbolicLink()) return targetPath;
    if (!allowRootLink) throw Error('目标目录不能是符号链接');
    return resolveAllowedRootLink(targetPath);
  };
  const resolvedHome = resolveEntry(requestedHome);
  const logical = installationPaths(resolvedHome);
  const root = resolveEntry(logical.root);
  const appEntry = join(root, 'antigravity');
  const appRoot = resolveEntry(appEntry);
  if (
    (root !== logical.root && (containsPath(root, logical.home) || containsPath(root, requestedHome))) ||
    (appRoot !== appEntry && (containsPath(root, appRoot) || containsPath(appRoot, root) || containsPath(appRoot, logical.home) || containsPath(appRoot, requestedHome)))
  ) {
    throw Error('目标目录重叠');
  }
  return {
    ...pathsAt(logical.home, root),
    logicalHome: requestedHome,
    homeIdentity: directoryIdentity(logical.home),
    appRoot,
    rootIdentity: directoryIdentity(root),
    appRootIdentity: directoryIdentity(appRoot),
    data: join(appRoot, 'plugin_data', PACKAGE_ID),
    sidecars: join(appRoot, 'sidecar_data', PACKAGE_ID),
    brain: join(appRoot, 'brain')
  };
}

export function assertOwnedPath(root, target, { allowRootLink = false } = {}) {
  const resolvedRoot = resolve(root), resolvedTarget = resolve(target);
  const rel = relative(resolvedRoot, resolvedTarget);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw Error('目标路径越界');
  let base = resolvedRoot;
  const rootStat = safeLstat(resolvedRoot);
  if (rootStat?.isSymbolicLink()) {
    if (!allowRootLink) throw Error('目标目录不能是符号链接');
    base = resolveAllowedRootLink(resolvedRoot);
  }
  let cur = base;
  for (const part of rel.split(/[\\/]/)) {
    cur = join(cur, part);
    if (safeLstat(cur)?.isSymbolicLink()) throw Error('目标路径包含符号链接');
  }
  return resolvedTarget;
}

const pathRoot = (paths, targetPath) => containsPath(paths.appRoot, targetPath) ? paths.appRoot : paths.root;

export function assertPinnedPath(paths, target, { allowRootLink = true } = {}) {
  const current = maintenancePaths(paths.logicalHome || paths.home, { allowRootLink });
  if (relative(paths.home, current.home) || relative(paths.root, current.root) || relative(paths.appRoot, current.appRoot)) {
    throw Error('.gemini 目录已更改，请重新检查更新');
  }
  for (const key of ['homeIdentity', 'rootIdentity', 'appRootIdentity']) {
    if (paths[key] && paths[key] !== current[key]) throw Error('目标目录身份已更改');
    paths[key] ??= current[key];
  }
  return assertOwnedPath(pathRoot(paths, target), target);
}

const RETRYABLE_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RETRYABLE_RMDIR_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY']);

function retrySyncFs(fn, codes, maxRetries, retryDelay) {
  for (let attempt = 0; ; attempt++) {
    try { return fn(); }
    catch (error) {
      if (attempt >= maxRetries || !codes.has(error?.code)) throw error;
      syncWaitMs(retryDelay);
    }
  }
}

export function removeTreeEntries(target, { maxRetries = 8, retryDelay = 100 } = {}) {
  const stat = safeLstat(target);
  if (!stat) return;
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    retrySyncFs(() => {
      try { unlinkSync(target); }
      catch (error) { if (error?.code !== 'ENOENT') throw error; }
    }, RETRYABLE_FS_CODES, maxRetries, retryDelay);
    return;
  }
  let entries;
  try { entries = readdirSync(target); }
  catch (error) { if (error?.code === 'ENOENT') return; throw error; }
  for (const name of entries) {
    removeTreeEntries(join(target, name), { maxRetries, retryDelay });
  }
  retrySyncFs(() => {
    try { rmdirSync(target); }
    catch (error) { if (error?.code !== 'ENOENT') throw error; }
  }, RETRYABLE_RMDIR_CODES, maxRetries, retryDelay);
}

function copyTree(from, to, { errorOnExist = false, maxRetries = 8, retryDelay = 100 } = {}) {
  const stat = lstatSync(from);
  if (stat.isSymbolicLink()) throw Error('复制目录中包含符号链接');
  if (stat.isDirectory()) {
    const existing = safeLstat(to);
    if (existing) {
      if (existing.isSymbolicLink() || !existing.isDirectory()) {
        throw Object.assign(Error(`EEXIST: destination is not a directory '${to}'`), { code: 'EEXIST' });
      }
      if (errorOnExist) {
        throw Object.assign(Error(`EEXIST: file already exists, mkdir '${to}'`), { code: 'EEXIST' });
      }
    } else {
      mkdirSync(to, { recursive: true });
    }
    for (const name of readdirSync(from)) {
      copyTree(join(from, name), join(to, name), { errorOnExist, maxRetries, retryDelay });
    }
    return;
  }
  if (safeLstat(to)?.isSymbolicLink()) throw Error('目标路径包含符号链接');
  mkdirSync(dirname(to), { recursive: true });
  retrySyncFs(
    () => copyFileSync(from, to, errorOnExist ? fsConstants.COPYFILE_EXCL : 0),
    RETRYABLE_FS_CODES,
    errorOnExist ? 0 : maxRetries,
    retryDelay
  );
  if (process.platform !== 'win32') {
    try { chmodSync(to, stat.mode & 0o777); } catch {}
  }
}

function assertTree(targetPath) {
  const stat = safeLstat(targetPath);
  if (!stat) return;
  if (stat.isSymbolicLink()) throw Error('清理目录中包含符号链接');
  if (stat.isDirectory()) {
    for (const name of readdirSync(targetPath)) assertTree(join(targetPath, name));
  }
}

function removeTree(root, targetPath, options) {
  assertOwnedPath(root, targetPath, options);
  assertTree(targetPath);
  removeTreeEntries(targetPath, { maxRetries: 8, retryDelay: 100 });
}

function removePinnedTree(paths, targetPath) {
  removeTree(pathRoot(paths, targetPath), assertPinnedPath(paths, targetPath));
}

const allowsGitRoot = (env = process.env) => String(env?.AGY_UPDATE_ALLOW_GIT_HOME ?? '').trim() === '1';

function isSourceDestination(destination, source, { root, env = process.env } = {}) {
  if (source && !relative(realpathSync(source), destination)) return true;
  const allowedGitRoot = root && allowsGitRoot(env) ? resolve(root) : '';
  for (let directory = destination; ; directory = dirname(directory)) {
    const marker = join(directory, '.git');
    const git = safeLstat(marker);
    if (git) {
      if (directory === destination) return true;
      if (allowedGitRoot && !relative(allowedGitRoot, directory)) {
        if (directory === dirname(directory)) return false;
        continue;
      }
      if (!git.isDirectory()) return true;
      if (['HEAD', 'config', 'objects', 'refs', 'commondir'].some(name => safeLstat(join(marker, name)))) return true;
    }
    if (directory === dirname(directory)) return false;
  }
}

function installedIdentity(paths, { env = process.env } = {}) {
  const installed = assertPinnedPath(paths, paths.installed);
  if (isSourceDestination(installed, undefined, { root: paths.root, env })) throw Error('安装位置是源码仓库');
  const identity = directoryIdentity(installed);
  if (identity && JSON.parse(readFileSync(assertPinnedPath(paths, join(installed, 'plugin.json')), 'utf8')).name !== PACKAGE_ID) {
    throw Error('安装位置包含其他项目');
  }
  return identity;
}

function removeInstalled(paths, identity, { env = process.env } = {}) {
  assertTree(assertPinnedPath(paths, paths.installed));
  if (installedIdentity(paths, { env }) !== identity) throw Error('安装目录身份已更改');
  if (identity) removeTreeEntries(paths.installed, { maxRetries: 8, retryDelay: 100 });
}

function checkReplacement(paths, from, to) {
  assertPinnedPath(paths, from);
  assertPinnedPath(paths, to);
  if (!lstatSync(from).isDirectory()) throw Error('替换来源必须是目录');
  assertTree(from);
  assertTree(to);
}

function renameOrCopy(paths, from, to, { allowCopy = true, fromIdentity, env = process.env } = {}) {
  checkReplacement(paths, from, to);
  if (fromIdentity !== undefined && installedIdentity(paths, { env }) !== fromIdentity) throw Error('安装目录身份已更改');
  try { renameSync(from, to); }
  catch (error) {
    if (error.code !== 'EXDEV' || !allowCopy) throw error;
    const temporary = assertPinnedPath(paths, join(dirname(to), `.agy-copy-${randomUUID()}`));
    try {
      copyTree(from, temporary, { errorOnExist: true });
      checkReplacement(paths, temporary, to);
      renameSync(temporary, to);
    } finally {
      if (existsSync(temporary)) removePinnedTree(paths, temporary);
    }
  }
}

async function move(paths, from, to, options = {}) {
  const { maxRetries = 20, retryDelay = 100, ...renameOpts } = options || {};
  for (let i = 0; ; i++) {
    try { renameOrCopy(paths, from, to, renameOpts); return; }
    catch (error) {
      if (i >= maxRetries || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      await new Promise(r => setTimeout(r, retryDelay));
    }
  }
}

function synchronize(paths, from, to) {
  checkReplacement(paths, from, to);
  function prepare(source, target) {
    const directory = lstatSync(source).isDirectory();
    if (existsSync(target) && lstatSync(target).isDirectory() !== directory) removeTree(to, target);
    if (directory) {
      mkdirSync(target, { recursive: true });
      for (const name of readdirSync(source)) prepare(join(source, name), join(target, name));
    }
  }
  prepare(from, to);
  copyTree(from, to);
  function prune(source, target) {
    let entries;
    try { entries = readdirSync(target); } catch (error) { if (error?.code === 'ENOENT') return; throw error; }
    for (const name of entries) {
      const targetPath = join(target, name), original = join(source, name);
      let stat;
      try { stat = lstatSync(targetPath); } catch (error) { if (error?.code === 'ENOENT') continue; throw error; }
      const directory = !stat.isSymbolicLink() && stat.isDirectory();
      if (existsSync(original)) { if (directory) prune(original, targetPath); continue; }
      if (directory) {
        prune(original, targetPath);
        try { rmdirSync(targetPath); } catch (error) { if (error?.code !== 'ENOENT' && !RETRYABLE_RMDIR_CODES.has(error?.code)) throw error; }
      } else {
        try {
          retrySyncFs(() => {
            try { unlinkSync(targetPath); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
          }, RETRYABLE_FS_CODES, 2, 10);
        } catch (error) { if (!RETRYABLE_FS_CODES.has(error?.code)) throw error; }
      }
    }
  }
  prune(from, to);
}

export function atomicJson(targetPath, value) {
  atomicWriteJson(targetPath, value, { mode: 0o600 });
}

function readConfig(targetPath) {
  if (!existsSync(targetPath)) return {};
  const value = JSON.parse(readFileSync(targetPath, 'utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('客户端配置格式无效');
  return value;
}

function changeConfig(paths, fn) {
  assertPinnedPath(paths, paths.config);
  const config = readConfig(paths.config);
  fn(config);
  atomicJson(paths.config, config);
}

export const UPDATE_TIMEOUT_MS = 180_000;
const OPERATION_LOCK_MAX_AGE_MS = 5 * UPDATE_TIMEOUT_MS;
const activeMaintenanceLocks = new Set();

function readOperationLock(targetPath) {
  let handle;
  try { handle = openSync(targetPath, 'r'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  try {
    const stat = fstatSync(handle, { bigint: true });
    const text = readFileSync(handle, 'utf8');
    let owner;
    try { owner = JSON.parse(text); } catch {}
    return {
      owner,
      mtimeMs: Number(stat.mtimeMs),
      identity: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${stat.mtimeNs}:${stat.size}`
    };
  } finally {
    closeSync(handle);
  }
}

function isStaleOperationLock({ owner, mtimeMs }, activeLocks) {
  if (!Number.isInteger(owner?.pid) || owner.pid <= 0 || owner.pid > 0x7fffffff ||
      typeof owner.nonce !== 'string' || !owner.nonce) return true;
  if (owner.pid === process.pid) return !activeLocks.has(owner.nonce);
  const startedAt = owner.startedAt === undefined ? mtimeMs : owner.startedAt;
  if (!Number.isFinite(startedAt) || startedAt <= 0 || Date.now() - startedAt > OPERATION_LOCK_MAX_AGE_MS) return true;
  try { process.kill(owner.pid, 0); }
  catch (error) { return error.code === 'ESRCH'; }
  return false;
}

const LINK_UNSUPPORTED_CODES = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EINVAL', 'EMLINK', 'EISDIR']);

export function acquireOperationLock(paths, targetPath, busyMessage, activeLocks) {
  const owner = { pid: process.pid, nonce: randomUUID(), startedAt: Date.now() };
  const staged = assertPinnedPath(paths, `${targetPath}.${owner.nonce}.tmp`);
  let linksUnsupported = false;
  function create(target) {
    if (!linksUnsupported) {
      try { linkSync(staged, target); return; }
      catch (error) {
        if (!LINK_UNSUPPORTED_CODES.has(error.code)) throw error;
        linksUnsupported = true;
      }
    }
    const handle = openSync(target, 'wx', 0o600);
    try { writeFileSync(handle, JSON.stringify(owner)); } finally { closeSync(handle); }
  }
  function publish(target) {
    while (true) {
      try { create(assertPinnedPath(paths, target)); return; }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      const previous = readOperationLock(target);
      if (!previous) continue;
      if (!isStaleOperationLock(previous, activeLocks)) throw Error(busyMessage);
      const guard = `${target}.reap`;
      publish(guard);
      try {
        if (readOperationLock(target)?.identity === previous.identity) unlinkSync(assertPinnedPath(paths, target));
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
      finally { unlinkSync(assertPinnedPath(paths, guard)); }
    }
  }
  try {
    writeFileSync(staged, JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
    publish(targetPath);
    return owner;
  } finally {
    try { unlinkSync(assertPinnedPath(paths, staged)); } catch {}
  }
}

function acquireMaintenanceLock(paths) {
  const lockPath = assertPinnedPath(paths, join(paths.data, 'maintenance.lock'));
  mkdirSync(paths.data, { recursive: true });
  assertPinnedPath(paths, lockPath);
  const { appRoot, appRootIdentity } = paths;
  const dataIdentity = directoryIdentity(paths.data);
  const { nonce } = acquireOperationLock(paths, lockPath, '已有安装或更新正在进行', activeMaintenanceLocks);
  activeMaintenanceLocks.add(nonce);
  return () => {
    try {
      assertOwnedPath(appRoot, lockPath);
      if (
        directoryIdentity(appRoot) === appRootIdentity &&
        directoryIdentity(paths.data) === dataIdentity &&
        JSON.parse(readFileSync(lockPath, 'utf8')).nonce === nonce
      ) {
        unlinkSync(lockPath);
      }
    } catch {} finally {
      activeMaintenanceLocks.delete(nonce);
    }
  };
}

async function withLock(paths, fn) {
  const release = acquireMaintenanceLock(paths);
  try { return await fn(); } finally { release(); }
}

let hostManagedSidecar = false;
export function markHostManagedSidecar(enabled = true) {
  hostManagedSidecar = Boolean(enabled);
}

const withPinnedPaths = paths => typeof paths?.appRoot === 'string' ? paths : maintenancePaths(paths.home);

export function isHostManagedSidecar(paths) {
  if (hostManagedSidecar) return true;
  const pinned = withPinnedPaths(paths);
  const runtime = assertPinnedPath(pinned, join(pinned.data, 'runtime'));
  return runtimeRecords(runtime).some(record => basename(record.file).startsWith(`${process.pid}-`));
}

export function isMaintenanceLockBusy(paths) {
  const pinned = withPinnedPaths(paths);
  const lockPath = assertPinnedPath(pinned, join(pinned.data, 'maintenance.lock'));
  const existing = readOperationLock(lockPath);
  return Boolean(existing && !isStaleOperationLock(existing, activeMaintenanceLocks));
}

const installRecoveryPath = paths => assertPinnedPath(paths, join(paths.data, 'install-recovery.json'));
const VALID_RECOVERY_ID = /^[0-9a-f-]{36}$/;
const VALID_RECOVERY_REPLACEMENTS = ['directory', 'in-place'];
const VALID_RECOVERY_PHASES = new Set(['replacing', 'verifying', 'verified']);

function isValidInstallRecoveryRecord(recovery) {
  if (!recovery || typeof recovery !== 'object' || Array.isArray(recovery)) return false;
  const { id, replacement, hadInstallation, phase } = recovery;
  const phaseValid = phase === undefined || VALID_RECOVERY_PHASES.has(phase);
  return typeof id === 'string' && VALID_RECOVERY_ID.test(id) &&
    VALID_RECOVERY_REPLACEMENTS.includes(replacement) &&
    typeof hadInstallation === 'boolean' &&
    phaseValid;
}

export function inspectPendingInstallRecovery(paths) {
  try {
    const pinned = withPinnedPaths(paths);
    const marker = installRecoveryPath(pinned);
    if (!existsSync(marker)) {
      return { exists: false, valid: true, recoverable: false, phase: null, id: null, markerKey: null, reason: null, needsRollback: false };
    }
    let mtimeMs = 0, size = 0;
    try { const st = statSync(marker); mtimeMs = Math.trunc(st.mtimeMs); size = st.size; } catch {}
    let recovery;
    try { recovery = JSON.parse(readFileSync(marker, 'utf8')); }
    catch { return { exists: true, valid: false, recoverable: false, phase: null, id: null, markerKey: `invalid:${mtimeMs}:${size}`, reason: 'malformed', needsRollback: false }; }
    if (!isValidInstallRecoveryRecord(recovery)) {
      return {
        exists: true,
        valid: false,
        recoverable: false,
        phase: typeof recovery?.phase === 'string' ? recovery.phase : null,
        id: typeof recovery?.id === 'string' ? recovery.id : null,
        markerKey: `invalid:${mtimeMs}:${size}`,
        reason: 'malformed',
        needsRollback: false
      };
    }
    const { id, replacement, hadInstallation, phase } = recovery;
    const normalizedPhase = phase ?? null;
    const markerKey = `${id}:${normalizedPhase ?? ''}:${replacement}:${hadInstallation ? 1 : 0}:${mtimeMs}:${size}`;
    if (phase === 'verified') {
      return { exists: true, valid: true, recoverable: true, phase: normalizedPhase, id, markerKey, reason: null, needsRollback: false };
    }
    const backup = assertPinnedPath(pinned, join(pinned.data, 'backups', id, 'plugin'));
    const hasBackup = existsSync(backup);
    const hasInstalled = existsSync(assertPinnedPath(pinned, pinned.installed));
    if (!hasBackup && hadInstallation && (phase === 'verifying' || !hasInstalled)) {
      return { exists: true, valid: true, recoverable: false, phase: normalizedPhase, id, markerKey, reason: 'missing-backup', needsRollback: false };
    }
    return { exists: true, valid: true, recoverable: true, phase: normalizedPhase, id, markerKey, reason: null, needsRollback: true };
  } catch {
    return { exists: false, valid: false, recoverable: false, phase: null, id: null, markerKey: null, reason: 'error', needsRollback: false };
  }
}

function previousPlugin(paths) {
  try {
    const config = readConfig(assertOwnedPath(paths.root, paths.config));
    return config.plugins?.[PACKAGE_ID];
  } catch {
    return undefined;
  }
}

function trySetPlugin(paths, value) {
  try {
    changeConfig(paths, config => {
      config.plugins ||= {};
      if (value === undefined) delete config.plugins[PACKAGE_ID];
      else config.plugins[PACKAGE_ID] = value;
    });
    return true;
  } catch (error) {
    if (['EPERM', 'EACCES'].includes(error?.code)) return false;
    throw error;
  }
}

export async function recoverInterruptedInstall(paths, { stop = stopRuntimes, env = process.env } = {}) {
  const marker = installRecoveryPath(paths);
  if (!existsSync(marker)) return false;
  let release;
  try { release = acquireMaintenanceLock(paths); }
  catch (error) {
    if (error.message === '已有安装或更新正在进行') return false;
    throw error;
  }
  try {
    if (!existsSync(marker)) return false;
    const recovery = JSON.parse(readFileSync(marker, 'utf8'));
    if (!isValidInstallRecoveryRecord(recovery)) throw Error('安装恢复记录无效');
    const { id, previous, replacement, hadInstallation, phase } = recovery;
    const backup = assertPinnedPath(paths, join(paths.data, 'backups', id, 'plugin'));
    const stage = assertPinnedPath(paths, join(paths.data, 'staging', id));
    const installed = assertPinnedPath(paths, paths.installed);
    if (phase !== 'verified') {
      const identity = installedIdentity(paths, { env });
      const runtime = assertPinnedPath(paths, join(paths.data, 'runtime'));
      if (stop === stopRuntimes && isHostManagedSidecar(paths)) return false;
      const current = previousPlugin(paths);
      if (current?.enabled === true) trySetPlugin(paths, { ...current, enabled: false });
      await stop(runtime);
      if (installedIdentity(paths, { env }) !== identity) throw Error('安装目录身份已更改');
      assertPinnedPath(paths, backup);
      assertPinnedPath(paths, marker);
      if (existsSync(backup)) {
        if (replacement === 'in-place') synchronize(paths, backup, installed);
        else {
          checkReplacement(paths, backup, installed);
          if (phase === 'verifying') atomicJson(marker, { ...recovery, phase: 'replacing' });
          removeInstalled(paths, identity, { env });
          renameOrCopy(paths, backup, installed);
        }
      } else if (!hadInstallation && existsSync(installed)) {
        removeInstalled(paths, identity, { env });
      } else if (hadInstallation && (phase === 'verifying' || !identity)) {
        throw Error('安装备份缺失');
      }
      trySetPlugin(paths, phase === undefined && previous === null ? undefined : previous);
    }
    unlinkSync(assertPinnedPath(paths, marker));
    try { if (existsSync(stage)) removePinnedTree(paths, stage); } catch {}
    return phase !== 'verified';
  } finally {
    release();
  }
}

const minimumSidecarNode = [22, 13];
const hasNonAscii = value => typeof value === 'string' && /[^\x00-\x7f]/.test(value);
const isAsciiNodePath = value => typeof value === 'string' && value.length > 0 && !/[^\x20-\x7e]/.test(value) && /(?:^|[\\/])node\.exe$/i.test(value);

function getEnvValue(env, name) {
  if (!env || typeof env !== 'object') return '';
  if (typeof env[name] === 'string') return env[name];
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower && typeof value === 'string') return value;
  }
  return '';
}

function parseNodeVersion(value) {
  const match = String(value || '').match(/v?(\d+)\.(\d+)(?:\.(\d+))?/i);
  return match ? [Number(match[1]), Number(match[2])] : null;
}

function isSupportedNodeVersion(value) {
  const version = parseNodeVersion(value);
  return Boolean(version && (version[0] > minimumSidecarNode[0] || (version[0] === minimumSidecarNode[0] && version[1] >= minimumSidecarNode[1])));
}

function defaultProbeNode(command) {
  if (typeof command !== 'string' || !command.trim() || /[\r\n]/.test(command)) return { exit: 1, version: '' };
  let result;
  if (/\.(?:cmd|bat)$/i.test(command)) {
    if (command.includes('"')) return { exit: 1, version: '' };
    result = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `""${command}" --version"`], {
      encoding: 'utf8',
      windowsHide: true,
      windowsVerbatimArguments: true,
      timeout: 5000
    });
  } else {
    result = spawnSync(command, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  }
  if (result.error) return { exit: 1, version: '' };
  return { exit: result.status ?? 1, version: `${result.stdout || ''}${result.stderr || ''}` };
}

function defaultFindNodeInPath(env) {
  const result = spawnSync('where.exe', ['node'], { encoding: 'utf8', windowsHide: true, timeout: 5000, ...(env ? { env } : {}) });
  if (result.error || result.status !== 0) return [];
  return String(result.stdout || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

function probeSucceeded(result) {
  if (typeof result === 'boolean') return result;
  if (typeof result === 'number') return result === 0;
  if (result && typeof result === 'object') {
    if ('ok' in result) return Boolean(result.ok);
    const exit = result.exit ?? result.status ?? result.exitCode;
    return Number(exit) === 0;
  }
  return false;
}

function probeVersion(result) {
  if (typeof result === 'string') return result;
  return String(result?.version ?? result?.stdout ?? '');
}

export function resolveWindowsSidecarNodeCommand({
  platform = process.platform,
  env = process.env,
  home = homedir(),
  execPath = process.execPath,
  probeNode = defaultProbeNode,
  findNodeInPath = defaultFindNodeInPath
} = {}) {
  if (platform !== 'win32') return { patched: false, command: 'node', reason: 'non-windows' };
  const appData = getEnvValue(env, 'APPDATA');
  const userProfile = getEnvValue(env, 'USERPROFILE');
  const sidecarPath = appData ? join(appData, 'Antigravity', 'bin', 'agy-node.cmd') : null;
  const nonAsciiTrigger = [home, userProfile, appData].some(hasNonAscii);
  let brokenAgyNodeTrigger = false;
  if (!nonAsciiTrigger && sidecarPath && existsSync(sidecarPath)) {
    try {
      const result = probeNode(sidecarPath);
      const versionText = probeVersion(result).trim();
      brokenAgyNodeTrigger = !probeSucceeded(result) || (versionText.length > 0 && !parseNodeVersion(versionText));
    } catch {
      brokenAgyNodeTrigger = true;
    }
  }
  if (!nonAsciiTrigger && !brokenAgyNodeTrigger) {
    return { patched: false, command: 'node', reason: 'not-needed' };
  }
  const trigger = nonAsciiTrigger ? 'non-ascii-path' : 'broken-agy-node';
  const candidates = [];
  const trimmedExec = typeof execPath === 'string' ? execPath.trim() : '';
  if (isAsciiNodePath(trimmedExec)) candidates.push(trimmedExec);
  try {
    for (const rawCandidate of findNodeInPath(env) || []) {
      const candidate = typeof rawCandidate === 'string' ? rawCandidate.trim() : '';
      if (isAsciiNodePath(candidate)) candidates.push(candidate);
    }
  } catch {}
  const seen = new Set();
  for (const candidate of candidates) {
    const key = candidate.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const result = probeNode(candidate);
      if (probeSucceeded(result) && isSupportedNodeVersion(probeVersion(result))) {
        return { patched: true, command: candidate, reason: 'ascii-node', trigger };
      }
    } catch {}
  }
  return {
    patched: false,
    command: 'node',
    reason: 'node-not-found',
    trigger,
    warning: '检测到 Windows 用户目录包含非 ASCII 字符或 agy-node.cmd 异常，建议将 Node.js (>= 22.13) 安装在纯 ASCII 路径（如 C:\\Program Files\\nodejs\\）。'
  };
}

function patchStagedJson(stage, receipt, relativePath, patch) {
  const targetPath = join(stage, relativePath);
  const config = JSON.parse(readFileSync(targetPath, 'utf8'));
  if (patch(config) === false) return;
  const bytes = Buffer.from(JSON.stringify(config, null, 2) + '\n', 'utf8');
  writeFileSync(targetPath, bytes);
  const entry = receipt.files.find(file => file.path === relativePath);
  if (entry) entry.sha256 = sha256(bytes);
}

const PERSISTENT_HOOK_RELATIVE_SCRIPT = './scripts/persistent-mode-hook.mjs';
const PERSISTENT_HOOK_TEMPLATE_COMMAND = `node ${PERSISTENT_HOOK_RELATIVE_SCRIPT}`;
const HOOK_TOP_KEY = `${PACKAGE_ID}/persistent-mode`;

function quoteCmdArg(value, fallback) {
  return /[%!"\r\n]/.test(value) ? fallback : `"${value}"`;
}
function quoteShArg(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
function unquoteShArg(value) {
  return value.replaceAll("'\\''", "'");
}
function isNodeRuntime(exePath, platform) {
  if (platform === 'win32') {
    const name = win32.basename(exePath).toLowerCase();
    return name === 'node' || name === 'node.exe' || name.endsWith('.cmd') || name.endsWith('.bat');
  }
  return basename(exePath) === 'node';
}

function parsePosixManagedHook(command, relativeScript = PERSISTENT_HOOK_RELATIVE_SCRIPT) {
  if (typeof command !== 'string') return null;
  const match = command.trim().match(/^(ELECTRON_RUN_AS_NODE=1\s+)?('(?:[^']|'\\'')*')\s+('(?:[^']|'\\'')*')$/);
  if (!match) return null;
  const exePath = unquoteShArg(match[2].slice(1, -1));
  const scriptPath = unquoteShArg(match[3].slice(1, -1));
  if (!exePath.startsWith('/') || !/^(?:antigravity(?:-app| helper)?|electron|node)$/i.test(posix.basename(exePath))) return null;
  const scriptBase = posix.basename(relativeScript).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!new RegExp(`(?:^|[\\\\/])scripts[\\\\/]${scriptBase}$`).test(scriptPath)) return null;
  return { hasElectronNodeEnv: Boolean(match[1]), exePath, scriptPath };
}

function parseWindowsManagedHook(command, relativeScript = PERSISTENT_HOOK_RELATIVE_SCRIPT) {
  if (typeof command !== 'string') return null;
  const escapedRel = relativeScript.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = command.trim().match(
    new RegExp(`^(?:(set\\s+"ELECTRON_RUN_AS_NODE=1"\\s*&&\\s*|set\\s+ELECTRON_RUN_AS_NODE=1&&\\s*)|(set\\s+ELECTRON_RUN_AS_NODE=1\\s+&&\\s*))?"([^"\\r\\n]+)"\\s+("([^"\\r\\n]+)"|${escapedRel})$`, 'i')
  );
  if (!match) return null;
  const exePath = match[3];
  const scriptPath = match[5] ?? match[4];
  if (!win32.isAbsolute(exePath) || !/^(?:antigravity(?: helper)?|electron|node)\.exe$/i.test(win32.basename(exePath))) return null;
  const scriptBase = posix.basename(relativeScript).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const isManagedScript = scriptPath === relativeScript ||
    (win32.isAbsolute(scriptPath) && new RegExp(`[\\\\/]scripts[\\\\/]${scriptBase}$`, 'i').test(scriptPath));
  if (!isManagedScript) return null;
  return { hasElectronNodeEnv: Boolean(match[1]), exePath, scriptPath };
}

function parseManagedHook(command, platform, relativeScript = PERSISTENT_HOOK_RELATIVE_SCRIPT) {
  return platform === 'win32'
    ? parseWindowsManagedHook(command, relativeScript)
    : parsePosixManagedHook(command, relativeScript);
}

function formatHookCommand(nodePath, scriptPath, platform, fallbackRelative = PERSISTENT_HOOK_RELATIVE_SCRIPT) {
  if (platform === 'win32') {
    const quotedExe = quoteCmdArg(nodePath, 'node');
    const quotedScript = quoteCmdArg(scriptPath, fallbackRelative);
    const prefix = quotedExe === 'node' || isNodeRuntime(nodePath, platform) ? '' : 'set "ELECTRON_RUN_AS_NODE=1" && ';
    return `${prefix}${quotedExe} ${quotedScript}`;
  }
  return `${isNodeRuntime(nodePath, platform) ? '' : 'ELECTRON_RUN_AS_NODE=1 '}${quoteShArg(nodePath)} ${quoteShArg(scriptPath)}`;
}

function patchStagedPersistentHook(stage, receipt, destination, nodePath, platform) {
  const persistentCommand = formatHookCommand(nodePath, join(destination, PERSISTENT_HOOK_RELATIVE_SCRIPT), platform, PERSISTENT_HOOK_RELATIVE_SCRIPT);
  patchStagedJson(stage, receipt, 'hooks.json', config => {
    const stopHandler = config[HOOK_TOP_KEY]?.Stop?.[0];
    if (stopHandler && (stopHandler.command === PERSISTENT_HOOK_TEMPLATE_COMMAND || parseManagedHook(stopHandler.command, platform))) {
      if (stopHandler.command !== persistentCommand) {
        stopHandler.command = persistentCommand;
        return true;
      }
    }
    return false;
  });
}

const receiptName = '.agy-install.json';

function optionalCachePath(paths, hash) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw Error('Invalid optional component hash');
  return assertPinnedPath(paths, join(paths.data, 'optional-components', hash));
}

function cacheOptionalFiles(paths, root, files) {
  for (const file of files) {
    const cachePath = optionalCachePath(paths, file.sha256);
    if (existsSync(cachePath) && sha256(readFileSync(cachePath)) === file.sha256) continue;
    const bytes = readFileSync(assertPinnedPath(paths, join(root, file.path)));
    if (sha256(bytes) !== file.sha256) throw Error('Optional component checksum mismatch');
    atomicWriteFile(cachePath, bytes, { mode: 0o600 });
  }
}

function syncOptionalFiles(paths, receipt, settings) {
  const existingOptional = Array.isArray(receipt.optionalFiles) ? receipt.optionalFiles : [];
  const newlyOptional = receipt.files.filter(file => optionalComponentSetting(file.path) && !existingOptional.some(opt => opt.path === file.path));
  const optionalFiles = receipt.optionalFiles
    ? [...existingOptional, ...newlyOptional]
    : receipt.files.filter(file => optionalComponentSetting(file.path));
  const installedFiles = receipt.files.filter(file => !optionalComponentSetting(file.path));
  for (const file of optionalFiles) {
    if (!safePackagePath(file.path) || !optionalComponentSetting(file.path)) throw Error('Invalid optional component path');
  }
  if (!receipt.optionalFiles) cacheOptionalFiles(paths, paths.installed, optionalFiles);
  else if (newlyOptional.length) cacheOptionalFiles(paths, paths.installed, newlyOptional);

  const persistentHooksActive = Boolean(
    settings?.enabled !== false &&
    hasActivePersistentSessions(paths.data)
  );
  const changes = [];
  for (const file of optionalFiles) {
    const enabled = file.path === 'hooks.json' ? persistentHooksActive : Boolean(settings?.[optionalComponentSetting(file.path)]);
    const target = assertPinnedPath(paths, join(paths.installed, file.path));
    const stat = safeLstat(target);
    if (stat && !stat.isFile()) throw Error('Optional component target is not a file');
    const original = stat ? readFileSync(target) : null;
    if (enabled) {
      installedFiles.push(file);
      if (original && sha256(original) === file.sha256) continue;
      const bytes = readFileSync(optionalCachePath(paths, file.sha256));
      if (sha256(bytes) !== file.sha256) throw Error('Optional component checksum mismatch');
      changes.push({ target, original, bytes });
    } else if (original) {
      changes.push({ target, original, bytes: null });
    }
  }
  const previousPaths = new Set(receipt.files.map(file => file.path));
  if (!changes.length && receipt.optionalFiles && installedFiles.length === previousPaths.size && installedFiles.every(file => previousPaths.has(file.path))) {
    return receipt;
  }
  const nextReceipt = { ...receipt, optionalFiles, files: installedFiles.sort((a, b) => a.path.localeCompare(b.path)) };
  const applied = [];
  try {
    for (const change of changes) {
      const { target, bytes } = change;
      assertPinnedPath(paths, target);
      if (bytes) atomicWriteFile(target, bytes, { mode: 0o644 });
      else unlinkSync(target);
      applied.push(change);
    }
    atomicWriteJson(assertPinnedPath(paths, join(paths.installed, receiptName)), nextReceipt, { mode: 0o600 });
  } catch (error) {
    for (const { target, original } of applied.reverse()) {
      assertPinnedPath(paths, target);
      if (original) atomicWriteFile(target, original, { mode: 0o644 });
      else { try { unlinkSync(target); } catch {} }
    }
    throw error;
  }
  return nextReceipt;
}

export async function updateInstalledComponentSettings({ home, pluginDir, dataDir }, settings, update, { env = process.env } = {}) {
  const logical = installationPaths(home);
  if (relative(logical.installed, pluginDir) && !safeLstat(logical.root)?.isSymbolicLink()) return update();
  const paths = maintenancePaths(home);
  if (
    (relative(paths.installed, pluginDir) && relative(logical.installed, pluginDir)) ||
    (relative(paths.data, dataDir) && relative(logical.data, dataDir))
  ) {
    return update();
  }
  assertPinnedPath(paths, paths.installed);
  if (isSourceDestination(paths.installed, undefined, { root: paths.root, env })) return update();
  const receiptPath = assertPinnedPath(paths, join(paths.installed, receiptName));
  return withLock(paths, () => {
    if (isSourceDestination(paths.installed, undefined, { root: paths.root, env }) || !existsSync(receiptPath)) {
      return update();
    }
    const receipt = JSON.parse(readFileSync(assertPinnedPath(paths, receiptPath), 'utf8'));
    const previous = settings.get();
    const next = update();
    try { syncOptionalFiles(paths, receipt, next); }
    catch (error) { settings.set(previous); throw error; }
    return next;
  });
}

export function repairInstalledPersistentHook({
  home = homedir(),
  installDir,
  platform = process.platform,
  env = process.env,
  execPath = process.execPath,
  exists = existsSync,
  resolveExecutable = resolveAntigravityExecutable
} = {}) {
  if (!installDir) return { repaired: false, reason: 'missing-install-dir' };
  const resolvedDir = resolve(installDir);
  let allowedRoot = '';
  try { allowedRoot = maintenancePaths(home).root; } catch {}
  if (isSourceDestination(resolvedDir, undefined, { root: allowedRoot, env })) return { repaired: false, reason: 'source-destination' };
  const paths = maintenancePaths(home);
  if (relative(paths.installed, resolvedDir) && relative(installationPaths(home).installed, resolvedDir)) {
    return { repaired: false, reason: 'unmanaged' };
  }
  const hooksPath = assertPinnedPath(paths, join(paths.installed, 'hooks.json'));
  const receiptPath = assertPinnedPath(paths, join(paths.installed, receiptName));
  if (!safeLstat(hooksPath)?.isFile() || !safeLstat(receiptPath)?.isFile()) return { repaired: false, reason: 'unmanaged' };
  const original = readFileSync(hooksPath);
  const config = JSON.parse(original);
  const stopHandler = config?.[HOOK_TOP_KEY]?.Stop?.[0];
  const parsedStop = parseManagedHook(stopHandler?.command, platform);
  if (!parsedStop) return { repaired: false, reason: 'already-valid' };

  let stopExePath = parsedStop.exePath;
  if (platform === 'linux' && ['antigravity', 'antigravity-app'].includes(posix.basename(stopExePath).toLowerCase()) && !exists(stopExePath)) {
    const resolved = resolveExecutable({ platform, env, home, execPath, wsl: false, exists });
    if (resolved && exists(resolved)) stopExePath = resolved;
  }
  const needsRepair = !(stopExePath === parsedStop.exePath && (parsedStop.hasElectronNodeEnv || isNodeRuntime(parsedStop.exePath, platform)));
  if (!needsRepair) return { repaired: false, reason: 'already-valid' };

  const expectedStopScript = assertPinnedPath(paths, join(paths.installed, PERSISTENT_HOOK_RELATIVE_SCRIPT));
  if (!safeLstat(expectedStopScript)?.isFile()) return { repaired: false, reason: 'unmanaged' };

  let release;
  try { release = acquireMaintenanceLock(paths); }
  catch (error) {
    if (error.message === '已有安装或更新正在进行') return { repaired: false, reason: 'busy' };
    throw error;
  }
  try {
    const receipt = JSON.parse(readFileSync(assertPinnedPath(paths, receiptPath), 'utf8'));
    const entry = receipt.id === PACKAGE_ID && Array.isArray(receipt.files) && receipt.files.find(file => file.path === 'hooks.json');
    if (!entry || entry.sha256 !== sha256(original) || !readFileSync(assertPinnedPath(paths, hooksPath)).equals(original)) {
      return { repaired: false, reason: 'modified' };
    }
    stopHandler.command = formatHookCommand(stopExePath, expectedStopScript, platform);
    const bytes = Buffer.from(JSON.stringify(config, null, 2) + '\n', 'utf8');
    const nextHash = sha256(bytes);
    entry.sha256 = nextHash;
    const optEntry = Array.isArray(receipt.optionalFiles) ? receipt.optionalFiles.find(file => file.path === 'hooks.json') : null;
    if (optEntry) {
      optEntry.sha256 = nextHash;
      atomicWriteFile(optionalCachePath(paths, nextHash), bytes, { mode: 0o600 });
    }
    atomicWriteFile(assertPinnedPath(paths, hooksPath), bytes, { mode: 0o644 });
    atomicWriteJson(assertPinnedPath(paths, receiptPath), receipt, { mode: 0o600 });
    return { repaired: true, command: stopHandler.command };
  } finally {
    release();
  }
}

export async function installPlugin({
  source,
  bundle,
  crossVersion = false,
  home = homedir(),
  expectedRoot,
  stop = stopRuntimes,
  verify,
  beforeReplace,
  retainBackup = true,
  recoverOnInterrupt = false,
  platform = process.platform,
  env = process.env,
  execPath = process.execPath,
  registerConfig = true,
  probeNode,
  findNodeInPath
} = {}) {
  const paths = maintenancePaths(home);
  if (expectedRoot && relative(expectedRoot, paths.root)) throw Error('.gemini 目录已更改，请重新检查更新');
  const payload = bundle ? validatePackage(bundle, undefined, { crossVersion }) : collectPackage(resolve(source));
  assertOwnedPath(paths.root, paths.installed);
  if (isSourceDestination(paths.installed, source, { root: paths.root, env })) throw Error('安装位置是源码仓库');

  return withLock(paths, async () => {
    const previous = previousPlugin(paths);
    const id = randomUUID();
    const stage = join(paths.data, 'staging', id);
    const backup = join(paths.data, 'backups', id, 'plugin');
    assertPinnedPath(paths, stage);
    assertPinnedPath(paths, backup);
    const runtime = assertPinnedPath(paths, join(paths.data, 'runtime'));
    const launcherStatePath = assertPinnedPath(paths, join(paths.data, 'launcher-state.json'));
    const marker = recoverOnInterrupt ? installRecoveryPath(paths) : null;
    if (marker && existsSync(marker)) throw Error('有待恢复的安装');
    const originalIdentity = installedIdentity(paths, { env });
    const hadInstallation = Boolean(originalIdentity);
    const markRecovery = (phase, replacement) => {
      if (marker) atomicJson(installRecoveryPath(paths), { id, previous, replacement, hadInstallation, phase });
    };
    const clearMarker = () => {
      if (marker && existsSync(marker)) unlinkSync(installRecoveryPath(paths));
    };
    let moved = false, promoted = false, inPlace = false, disabled = false, receipt, promotedIdentity, result, configRegistered = false;
    try {
      receipt = writePackage(payload, stage, { crossVersion });
      const sidecarNode = resolveWindowsSidecarNodeCommand({
        platform, env, home: paths.home, execPath,
        ...(probeNode ? { probeNode } : {}),
        ...(findNodeInPath ? { findNodeInPath } : {})
      });
      if (sidecarNode.patched) {
        patchStagedJson(stage, receipt, 'sidecars/persistent/sidecar.json', config => { config.command = sidecarNode.command; });
      }
      patchStagedPersistentHook(stage, receipt, paths.installed, sidecarNode.patched ? sidecarNode.command : execPath, platform);
      const previousReceipt = existsSync(join(paths.installed, receiptName))
        ? JSON.parse(readFileSync(join(paths.installed, receiptName), 'utf8'))
        : {};
      receipt.sourceRoot = source ? resolve(source) : previousReceipt.sourceRoot;
      receipt.optionalFiles = receipt.files.filter(file => optionalComponentSetting(file.path));
      cacheOptionalFiles(paths, stage, receipt.optionalFiles);
      atomicJson(join(stage, receiptName), receipt);
      if (typeof beforeReplace === 'function') {
        await beforeReplace({ paths, version: payload.version, stage });
      }
      markRecovery('replacing', 'directory');
      disabled = true;
      if (registerConfig) trySetPlugin(paths, { ...previous, enabled: false });
      await stop(runtime);
      assertPinnedPath(paths, stage);
      if (installedIdentity(paths, { env }) !== originalIdentity) throw Error('安装目录身份已更改');
      if (existsSync(assertPinnedPath(paths, paths.installed))) {
        mkdirSync(dirname(assertPinnedPath(paths, backup)), { recursive: true });
        try {
          await move(paths, paths.installed, backup, { allowCopy: false, fromIdentity: originalIdentity, env });
        } catch (error) {
          if (!['EPERM', 'EACCES', 'EBUSY', 'EXDEV'].includes(error.code)) throw error;
          checkReplacement(paths, paths.installed, backup);
          const copy = assertPinnedPath(paths, join(dirname(backup), 'copying'));
          copyTree(paths.installed, copy);
          markRecovery('replacing', 'in-place');
          await move(paths, copy, backup, { allowCopy: false, maxRetries: 20, retryDelay: 150 });
          inPlace = true;
        }
        moved = true;
      }
      mkdirSync(dirname(assertPinnedPath(paths, paths.installed)), { recursive: true });
      if (inPlace) synchronize(paths, stage, paths.installed);
      else await move(paths, stage, paths.installed);
      promoted = true;
      promotedIdentity = installedIdentity(paths, { env });
      try { migrateLegacyPowertoolsSessions(paths.data); } catch {}
      assertPinnedPath(paths, join(paths.data, 'settings.json'));
      receipt = syncOptionalFiles(paths, receipt, createSettingsStore(paths.data).get());
      for (const file of receipt.files) {
        if (sha256(readFileSync(join(paths.installed, file.path))) !== file.sha256) throw Error('安装后校验失败');
      }
      if (runtimeRecords(runtime).length > 0) await stop(runtime).catch(() => {});
      markRecovery('verifying', inPlace ? 'in-place' : 'directory');
      configRegistered = registerConfig ? trySetPlugin(paths, { ...previous, enabled: true }) : false;
      if (verify) await verify({ paths, version: payload.version });

      assertPinnedPath(paths, launcherStatePath);
      let skipLauncherConfig = false;
      if (verify && process.platform !== 'darwin' && existsSync(launcherStatePath)) {
        try {
          const ls = JSON.parse(readFileSync(launcherStatePath, 'utf8'));
          if ((Array.isArray(ls?.shortcuts) && ls.shortcuts.length > 0) || (Array.isArray(ls?.desktopEntries) && ls.desktopEntries.length > 0)) {
            skipLauncherConfig = true;
          }
        } catch {}
      }
      if (!skipLauncherConfig) {
        try { configureLaunchers({ home: paths.home, dataDir: paths.data }); } catch {}
      }
      try {
        const statePath = assertPinnedPath(paths, join(paths.data, 'update-state.json'));
        if (existsSync(statePath)) {
          const prev = JSON.parse(readFileSync(statePath, 'utf8'));
          if (['completed', 'failed', 'rolled-back'].includes(prev?.status)) unlinkSync(statePath);
        }
      } catch {}
      clearMarker();
      result = {
        version: payload.version,
        destination: paths.installed,
        backup: moved && retainBackup ? backup : null,
        restartRequired: !verify,
        configRegistered,
        replacement: inPlace ? 'in-place' : 'directory',
        ...(sidecarNode.warning ? { sidecarNodeWarning: sidecarNode.warning } : {})
      };
    } catch (error) {
      if (!disabled) throw error;
      if (registerConfig) trySetPlugin(paths, { ...previous, enabled: false });
      await stop(assertPinnedPath(paths, runtime)).catch(() => {});
      if (moved) checkReplacement(paths, backup, paths.installed);
      if (inPlace && moved) {
        if (installedIdentity(paths, { env }) !== originalIdentity) throw Error('安装目录身份已更改');
        synchronize(paths, backup, paths.installed);
      } else {
        if (moved) markRecovery('replacing', 'directory');
        if (promoted) removeInstalled(paths, promotedIdentity, { env });
        if (moved) {
          mkdirSync(dirname(paths.installed), { recursive: true });
          await move(paths, backup, paths.installed);
        }
      }
      if (registerConfig) trySetPlugin(paths, previous);
      clearMarker();
      error.rolledBack = true;
      throw error;
    } finally {
      if (existsSync(assertPinnedPath(paths, stage))) removePinnedTree(paths, stage);
      if (!moved && existsSync(assertPinnedPath(paths, dirname(backup)))) {
        try { removePinnedTree(paths, dirname(backup)); } catch {}
      }
    }
    if (!retainBackup && moved) removePinnedTree(paths, dirname(backup));
    return result;
  });
}

function pruneBestEffort(target) {
  const stat = safeLstat(target);
  if (!stat) return true;
  if (stat.isSymbolicLink()) throw Error('清理目录中包含符号链接');
  if (!stat.isDirectory()) {
    try { unlinkSync(target); return true; }
    catch (error) { if (['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) return false; throw error; }
  }
  let allRemoved = true;
  for (const name of readdirSync(target)) {
    if (!pruneBestEffort(join(target, name))) allRemoved = false;
  }
  try { rmdirSync(target); return allRemoved; }
  catch (error) { if (['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(error?.code)) return false; throw error; }
}

function removeInstalledForUninstall(paths, identity, { env = process.env } = {}) {
  assertTree(assertPinnedPath(paths, paths.installed));
  if (installedIdentity(paths, { env }) !== identity) throw Error('安装目录身份已更改');
  if (!identity) return { removed: true, lockedPath: '' };
  try {
    removeTreeEntries(paths.installed, { maxRetries: 12, retryDelay: 120 });
    return { removed: true, lockedPath: '' };
  } catch (error) {
    if (!['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(error?.code)) throw error;
    const cleared = pruneBestEffort(paths.installed);
    return { removed: cleared || !existsSync(paths.installed), lockedPath: existsSync(paths.installed) ? paths.installed : '' };
  }
}

export async function uninstallPlugin({ home = homedir(), purge = true, stop = stopRuntimes, env = process.env } = {}) {
  const paths = maintenancePaths(home);
  assertOwnedPath(paths.root, paths.installed);
  const runtime = assertPinnedPath(paths, join(paths.data, 'runtime'));
  assertPinnedPath(paths, join(paths.data, 'launcher-state.json'));
  const result = await withLock(paths, async () => {
    const identity = installedIdentity(paths, { env });
    trySetPlugin(paths, { ...previousPlugin(paths), enabled: false });
    await stop(runtime, { purge });
    try {
      changeConfig(paths, config => {
        delete config.plugins?.[PACKAGE_ID];
        for (const key of Object.keys(config.sidecars || {})) {
          if (key === PACKAGE_ID || key.startsWith(`${PACKAGE_ID}/`)) delete config.sidecars[key];
        }
      });
    } catch (error) {
      if (!['EPERM', 'EACCES'].includes(error?.code)) throw error;
    }
    const globalHooks = join(paths.root, 'config', 'hooks.json');
    assertPinnedPath(paths, globalHooks);
    if (existsSync(globalHooks)) {
      const config = readConfig(globalHooks);
      for (const key of Object.keys(config)) {
        if (key === PACKAGE_ID || key.startsWith(`${PACKAGE_ID}/`)) delete config[key];
      }
      atomicJson(globalHooks, config);
    }
    const removeRes = removeInstalledForUninstall(paths, identity, { env });
    const lockedPaths = removeRes.lockedPath ? [removeRes.lockedPath] : [];
    if (purge) {
      try { removePinnedTree(paths, paths.sidecars); }
      catch (error) {
        if (['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(error?.code) && existsSync(paths.sidecars)) {
          lockedPaths.push(paths.sidecars);
        } else {
          throw error;
        }
      }
    }
    return { removed: removeRes.removed, unregistered: true, purged: purge, lockedPaths };
  });
  try { restoreLaunchers({ home: paths.home, dataDir: paths.data }); } catch {}
  if (purge) {
    try { removePinnedTree(paths, paths.data); }
    catch (error) {
      if (['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(error?.code) && existsSync(paths.data)) {
        result.lockedPaths.push(paths.data);
      } else {
        throw error;
      }
    }
  }
  return result;
}
