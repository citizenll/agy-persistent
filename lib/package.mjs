import { readFileSync, readdirSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve, relative, dirname, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';

export const PACKAGE_ID = 'agy-persistent';
export const PACKAGE_ITEMS = [
  'assets',
  'docs',
  'sidecars',
  'lib',
  'scripts',
  'package.json',
  'plugin.json',
  'hooks.json',
  'project.json',
  'README.md',
  'README_EN.md',
  'LICENSE',
  'install.ps1',
  'uninstall.ps1',
  'install.sh',
  'uninstall.sh'
];

// hooks.json is dynamically synchronized onto disk only when at least one session has Persistent Mode enabled,
// matching Powertools' zero-idle-hook design so ordinary conversations incur zero Stop-hook subprocess spawns.
const optionalComponents = [
  ['hooks.json', 'persistentHooks']
];

export function optionalComponentSetting(path) {
  const name = String(path || '').toLowerCase();
  return optionalComponents.find(([component]) => component.endsWith('/')
    ? name.startsWith(component)
    : name === component)?.[1];
}

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const releaseName = version => `${PACKAGE_ID}-v${version}.bundle.gz`;

const versionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const coreRequired = ['package.json', 'plugin.json', 'sidecars/persistent/sidecar.json'];
const required = [
  'package.json',
  'plugin.json',
  'hooks.json',
  'project.json',
  'assets/logo.svg',
  'assets/hero-preview.svg',
  'docs/INSTALL_AGENT.md',
  'lib/atomic-fs.mjs',
  'lib/cdp-host.mjs',
  'lib/client-ui.js',
  'lib/launcher.mjs',
  'lib/lifecycle.mjs',
  'lib/package.mjs',
  'lib/paths.mjs',
  'lib/persistent-mode.mjs',
  'lib/prompt-prediction.mjs',
  'lib/proxy-fetch.mjs',
  'lib/runtime-control.mjs',
  'lib/settings.mjs',
  'lib/update-manager.mjs',
  'lib/updates.mjs',
  'lib/wsl.mjs',
  'scripts/build-release.mjs',
  'scripts/install.mjs',
  'scripts/persistent-mode-hook.mjs',
  'scripts/run-update-worker.cmd',
  'scripts/uninstall.mjs',
  'scripts/update-worker.mjs',
  'sidecars/persistent/main.mjs',
  'sidecars/persistent/sidecar.json'
];
const runtimeScripts = new Set([
  'install.mjs',
  'uninstall.mjs',
  'update-worker.mjs',
  'run-update-worker.cmd',
  'persistent-mode-hook.mjs',
  'build-release.mjs'
]);

export function safePackagePath(name) {
  if (typeof name !== 'string' || name.length >= 240 || name.includes('\\') || name.includes(':') || name.startsWith('/')) {
    return false;
  }
  const parts = name.split('/');
  if (!parts[0] || parts[0].startsWith('.')) return false;
  return parts.every(part =>
    part &&
    part !== '.' &&
    part !== '..' &&
    !/[ .]$/.test(part) &&
    !/[\x00-\x1f<>"|?*]/.test(part) &&
    !/^(con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(?:\.|$)/i.test(part)
  );
}

export function sanitizePluginReadme(content, version) {
  const summary = `<p>v${version} | MIT License | Antigravity 2.33+ | Node.js &gt;= 22.13 | Windows / macOS / Linux / WSL2</p>`;
  return content.replace(/<!--\s*plugin-badges:start\s*-->[\s\S]*?<!--\s*plugin-badges:end\s*-->/g, summary);
}

export function collectPackage(source) {
  const pkg = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
  const files = [];
  function visit(targetPath) {
    const stat = lstatSync(targetPath);
    if (stat.isSymbolicLink()) throw Error('安装包不能包含符号链接');
    if (stat.isDirectory()) {
      for (const name of readdirSync(targetPath).sort()) visit(join(targetPath, name));
      return;
    }
    if (!stat.isFile()) throw Error('安装包包含不支持的文件');
    const name = relative(source, targetPath).replaceAll('\\', '/');
    if (name.startsWith('scripts/') && !runtimeScripts.has(name.slice(8))) return;
    if (!safePackagePath(name)) throw Error('安装包路径无效: ' + name);
    let bytes = readFileSync(targetPath);
    if (name === 'README.md' || name === 'README_EN.md') {
      bytes = Buffer.from(sanitizePluginReadme(bytes.toString('utf8'), pkg.version), 'utf8');
    }
    files.push({ path: name, sha256: sha256(bytes), data: bytes.toString('base64') });
  }
  for (const item of PACKAGE_ITEMS) {
    try { lstatSync(join(source, item)); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    visit(join(source, item));
  }
  return validatePackage({
    format: 1,
    id: PACKAGE_ID,
    version: pkg.version,
    files: files.sort((a, b) => a.path.localeCompare(b.path))
  });
}

export function validatePackage(bundle, expectedVersion, { crossVersion = false } = {}) {
  if (
    bundle?.format !== 1 ||
    bundle.id !== PACKAGE_ID ||
    !versionPattern.test(bundle.version) ||
    (expectedVersion && bundle.version !== expectedVersion) ||
    !Array.isArray(bundle.files) ||
    bundle.files.length > 500
  ) {
    throw Error('安装包信息无效');
  }
  const names = new Set();
  const directories = new Set();
  let size = 0;
  for (const file of bundle.files) {
    if (!safePackagePath(file.path) || !/^([A-Za-z0-9+/]{4})*([A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(file.data || '')) {
      throw Error('安装包包含无效路径或文件数据');
    }
    const name = file.path.normalize('NFC').toLowerCase();
    if (names.has(name)) throw Error('安装包包含重复路径');
    if (directories.has(name)) throw Error('安装包包含文件与目录路径冲突');
    for (let slash = name.indexOf('/'); slash !== -1; slash = name.indexOf('/', slash + 1)) {
      const prefix = name.slice(0, slash);
      if (names.has(prefix)) throw Error('安装包包含文件与目录路径冲突');
      directories.add(prefix);
    }
    names.add(name);
    const bytes = Buffer.from(file.data, 'base64');
    size += bytes.length;
    if (size > 16 * 1024 * 1024 || sha256(bytes) !== file.sha256) throw Error('安装包校验失败');
  }
  for (const name of (crossVersion ? coreRequired : required)) {
    if (!names.has(name.toLowerCase())) throw Error('安装包缺少必要文件: ' + name);
  }
  const json = name => {
    const entry = bundle.files.find(file => file.path === name);
    if (!entry) throw Error('安装包缺少必要文件: ' + name);
    return JSON.parse(Buffer.from(entry.data, 'base64').toString('utf8'));
  };
  for (const name of ['package.json', 'plugin.json']) {
    const value = json(name);
    if (value.name !== PACKAGE_ID || value.version !== bundle.version) throw Error('安装包版本不一致');
  }
  if (json('sidecars/persistent/sidecar.json').env?.AGY_PERSISTENT_VERSION !== bundle.version) {
    throw Error('伴生进程版本不一致');
  }
  return bundle;
}

export function encodePackage(bundle) {
  return gzipSync(Buffer.from(JSON.stringify(validatePackage(bundle))), { level: 9 });
}

export function decodePackage(bytes, version, options) {
  return validatePackage(JSON.parse(gunzipSync(bytes, { maxOutputLength: 24 * 1024 * 1024 }).toString('utf8')), version, options);
}

function assertPackageTarget(root, parts) {
  let current = root;
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i]);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isSymbolicLink()) throw Error('安装包目标路径包含符号链接');
    if (i < parts.length - 1 && !stat.isDirectory()) throw Error('安装包目标路径不是目录');
    if (i === parts.length - 1 && stat.isDirectory()) throw Error('安装包目标路径不是文件');
  }
}

export function writePackage(bundle, destination, options) {
  validatePackage(bundle, undefined, options);
  const root = resolve(destination);
  let probe = root;
  let probeStat = lstatSync(probe, { throwIfNoEntry: false });
  while (!probeStat && dirname(probe) !== probe) {
    probe = dirname(probe);
    probeStat = lstatSync(probe, { throwIfNoEntry: false });
  }
  if (probeStat?.isSymbolicLink()) throw Error('安装包目标路径包含符号链接');
  if (probeStat && !probeStat.isDirectory()) throw Error('安装包目标路径不是目录');
  const targets = bundle.files.map(file => {
    const parts = file.path.split('/');
    const targetPath = resolve(root, ...parts);
    const rel = relative(root, targetPath);
    if (rel.startsWith('..') || isAbsolute(rel)) throw Error('安装包路径越界');
    assertPackageTarget(root, parts);
    return { file, path: targetPath };
  });
  mkdirSync(root, { recursive: true });
  for (const { file, path: targetPath } of targets) {
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, Buffer.from(file.data, 'base64'), {
      mode: file.path.endsWith('.sh') ? 0o755 : 0o644
    });
  }
  return {
    id: PACKAGE_ID,
    version: bundle.version,
    files: bundle.files.map(({ path, sha256: digest }) => ({ path, sha256: digest }))
  };
}
