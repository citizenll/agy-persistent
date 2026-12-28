import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { atomicWriteJson } from './atomic-fs.mjs';
import { appendWslEnv, isWslEnvironment, resolveWslWindowsExecutable } from './wsl.mjs';

export const DEBUG_FLAG = '--remote-debugging-port=0';
const HAS_DEBUG_RE = /(?:^|\s)--remote-debugging-port(?:=\S+|\s+\d+|\b)/;
const STRIP_DEBUG_RE = /(?:^|\s+)--remote-debugging-port=0(?=\s|$)/g;

const GUI_ENV_SCRUB_KEYS = [
  'ELECTRON_RUN_AS_NODE',
  'ELECTRON_NO_ATTACH_CONSOLE',
  'NODE_OPTIONS',
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_VSCODE_HOST',
  'PLUGIN_ROOT',
  'PLUGIN_DATA',
  'AGY_PERSISTENT_VERSION',
  'AGY_POWERTOOLS_VERSION'
];

export function cleanGuiEnv(baseEnv = process.env) {
  const out = { ...(baseEnv || {}) };
  for (const key of Object.keys(out)) {
    if (GUI_ENV_SCRUB_KEYS.some(target => target.toLowerCase() === key.toLowerCase())) {
      delete out[key];
    }
  }
  return out;
}

export function isRemoteSshEnvironment({ env = process.env, platform = process.platform, wsl } = {}) {
  if (platform === 'win32') return false;
  const inWsl = typeof wsl === 'boolean' ? wsl : isWslEnvironment({ platform, env });
  if (inWsl && platform !== 'linux') return false;
  if (env.DISPLAY || env.WAYLAND_DISPLAY) return false;
  if (inWsl) return Boolean(env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY);
  return Boolean(
    env.ANTIGRAVITY_VSCODE_HOST === '1' ||
    env.SSH_CONNECTION ||
    env.SSH_CLIENT ||
    env.SSH_TTY
  );
}

export function injectDebugArg(args = '') {
  const trimmed = String(args || '').trim();
  if (HAS_DEBUG_RE.test(trimmed)) return trimmed;
  return trimmed ? `${trimmed} ${DEBUG_FLAG}` : DEBUG_FLAG;
}

export function removeDebugArg(args = '') {
  return String(args || '').replace(STRIP_DEBUG_RE, ' ').replace(/\s{2,}/g, ' ').trim();
}

export function patchDesktopEntry(content) {
  let changed = false;
  const lines = String(content || '').split(/\r?\n/).map(line => {
    if (!/^Exec\s*=/.test(line) || HAS_DEBUG_RE.test(line)) return line;
    const eq = line.indexOf('=');
    const prefix = line.slice(0, eq + 1);
    const cmd = line.slice(eq + 1).trim();
    if (!/antigravity/i.test(cmd)) return line;
    const match = cmd.match(/^("[^"]+"|\S+)([\s\S]*)$/);
    if (!match) return line;
    changed = true;
    const rest = match[2].trim();
    return `${prefix}${match[1]} ${DEBUG_FLAG}${rest ? ` ${rest}` : ''}`;
  });
  return { content: lines.join('\n'), changed };
}

export function unpatchDesktopEntry(content) {
  let changed = false;
  const lines = String(content || '').split(/\r?\n/).map(line => {
    if (!/^Exec\s*=/.test(line) || !line.includes(DEBUG_FLAG)) return line;
    const next = line.replace(STRIP_DEBUG_RE, ' ').replace(/^(Exec\s*=\s*)/, '$1').replace(/\s{2,}/g, ' ').trimEnd();
    if (next !== line) changed = true;
    return next;
  });
  return { content: lines.join('\n'), changed };
}

export function resolveAntigravityExecutable({
  platform = process.platform,
  env = process.env,
  home = homedir(),
  wsl,
  exists = existsSync
} = {}) {
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    const prog = env.ProgramFiles || 'C:\\Program Files';
    const prog86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    for (const candidate of [
      join(local, 'Programs', 'antigravity', 'Antigravity.exe'),
      join(local, 'Programs', 'Antigravity', 'Antigravity.exe'),
      join(prog, 'Antigravity', 'Antigravity.exe'),
      join(prog86, 'Antigravity', 'Antigravity.exe')
    ]) {
      if (exists(candidate)) return candidate;
    }
    return '';
  }
  if (platform === 'darwin') {
    for (const candidate of [
      '/Applications/Antigravity.app/Contents/MacOS/Antigravity',
      join(home, 'Applications', 'Antigravity.app', 'Contents', 'MacOS', 'Antigravity')
    ]) {
      if (exists(candidate)) return candidate;
    }
    return '';
  }
  const inWsl = typeof wsl === 'boolean' ? wsl : isWslEnvironment({ platform, env });
  if (inWsl) {
    return resolveWslWindowsExecutable({ env, exists }).winPath || '';
  }
  for (const candidate of [
    '/usr/bin/antigravity',
    '/usr/bin/antigravity-app',
    '/opt/Antigravity/antigravity',
    join(home, '.local', 'bin', 'antigravity')
  ]) {
    if (exists(candidate)) return candidate;
  }
  return '';
}

function containsFoldedBytes(buf, lowerAsciiToken, stride = 1) {
  const len = lowerAsciiToken.length;
  if (!len || buf.length < len * stride) return false;
  const maxStart = buf.length - len * stride;
  for (let i = 0; i <= maxStart; i++) {
    let ok = true;
    for (let j = 0; j < len; j++) {
      const idx = i + j * stride;
      if (stride === 2 && buf[idx + 1] !== 0) { ok = false; break; }
      let byte = buf[idx];
      if (byte >= 65 && byte <= 90) byte += 32;
      if (byte !== lowerAsciiToken.charCodeAt(j)) { ok = false; break; }
    }
    if (ok) return true;
  }
  return false;
}

function readWindowsShortcutBytes(filePath) {
  try {
    const fd = openSync(filePath, 'r');
    try {
      const chunk = Buffer.allocUnsafe(256 * 1024);
      const bytesRead = readSync(fd, chunk, 0, chunk.length, 0);
      return chunk.subarray(0, bytesRead);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

export function inspectWindowsShortcutBytes(filePath) {
  const nameMatches = /antigravity/i.test(basename(String(filePath || '')));
  const buf = readWindowsShortcutBytes(filePath);
  if (!buf) {
    return { isAntigravity: nameMatches, hasDebugFlag: false, hasDefaultDebugFlag: false, readable: false };
  }
  const hasToken = token => containsFoldedBytes(buf, token, 1) || containsFoldedBytes(buf, token, 2);
  const isDirectLauncher = hasToken('agy-powertools-direct-launcher') || hasToken('launch-windows.mjs');
  const isAntigravity = !isDirectLauncher && (nameMatches || hasToken('antigravity.exe'));
  const hasDebugFlag = hasToken('--remote-debugging-port');
  const hasDefaultDebugFlag = hasToken('--remote-debugging-port=0');
  return { isAntigravity, hasDebugFlag, hasDefaultDebugFlag, readable: true };
}

function defaultRunPowerShell(script, env = process.env, wslEnvKeys = [], { timeout = 25000 } = {}) {
  const finalEnv = wslEnvKeys.length ? appendWslEnv(env, wslEnvKeys) : env;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    timeout,
    env: finalEnv
  });
  if (result.error || result.status !== 0) return null;
  return String(result.stdout || '').trim();
}

function windowsShortcutCandidates(home, env, sandbox = false) {
  const appData = sandbox ? join(home, 'AppData', 'Roaming') : (env.APPDATA || join(home, 'AppData', 'Roaming'));
  const dirs = new Set([
    join(home, 'Desktop'),
    join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup'),
    join(appData, 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar'),
    join(appData, 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'StartMenu')
  ]);
  if (!sandbox) {
    if (env.OneDrive) dirs.add(join(env.OneDrive, 'Desktop'));
    if (env.PUBLIC) dirs.add(join(env.PUBLIC, 'Desktop'));
    if (env.PROGRAMDATA) dirs.add(join(env.PROGRAMDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs'));
  }
  const found = new Set();
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isFile() && /\.lnk$/i.test(entry.name)) found.add(full);
        else if (entry.isDirectory() && /^antigravity$/i.test(entry.name)) {
          for (const sub of readdirSync(full, { withFileTypes: true })) {
            if (sub.isFile() && /\.lnk$/i.test(sub.name)) found.add(join(full, sub.name));
          }
        }
      }
    } catch {}
  }
  return [...found];
}

function readLauncherState(dataDir) {
  if (!dataDir) return { shortcuts: [], desktopEntries: [] };
  const statePath = join(dataDir, 'launcher-state.json');
  if (!existsSync(statePath)) return { shortcuts: [], desktopEntries: [] };
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    return {
      shortcuts: Array.isArray(parsed?.shortcuts) ? parsed.shortcuts.filter(s => typeof s === 'string') : [],
      desktopEntries: Array.isArray(parsed?.desktopEntries) ? parsed.desktopEntries.filter(s => typeof s === 'string') : []
    };
  } catch {
    return { shortcuts: [], desktopEntries: [] };
  }
}

function saveLauncherState(dataDir, state) {
  if (!dataDir) return;
  try {
    atomicWriteJson(join(dataDir, 'launcher-state.json'), state, { mode: 0o600 });
  } catch {}
}

function siblingCdpPluginInstalled(home) {
  return existsSync(join(home, '.gemini', 'config', 'plugins', 'agy-powertools', 'plugin.json'));
}

export function configureLaunchers({
  home = homedir(),
  dataDir = '',
  platform = process.platform,
  env = process.env,
  sandbox = false,
  runPowerShell = defaultRunPowerShell
} = {}) {
  const prev = readLauncherState(dataDir);
  if (platform === 'win32') {
    const targets = windowsShortcutCandidates(home, env, sandbox)
      .filter(file => {
        const info = inspectWindowsShortcutBytes(file);
        return info.isAntigravity && !info.hasDebugFlag;
      });
    if (!targets.length) return { shortcuts: prev.shortcuts, desktopEntries: prev.desktopEntries };
    const ps = [
      '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
      '$list = ConvertFrom-Json $env:AGY_LNK_TARGETS',
      '$ws = New-Object -ComObject WScript.Shell',
      '$changed = @()',
      'foreach ($p in $list) {',
      '  try {',
      '    $sc = $ws.CreateShortcut($p)',
      '    if ($sc.TargetPath -match "antigravity\\.exe$" -and $sc.Arguments -notmatch "--remote-debugging-port") {',
      `      $sc.Arguments = ($sc.Arguments.Trim() + " ${DEBUG_FLAG}").Trim()`,
      '      $sc.Save()',
      '      $changed += $p',
      '    }',
      '  } catch {}',
      '}',
      'ConvertTo-Json -Compress -InputObject @($changed)'
    ].join('; ');
    const raw = runPowerShell(ps, { ...env, AGY_LNK_TARGETS: JSON.stringify(targets) }, ['AGY_LNK_TARGETS']);
    let changed = [];
    try {
      const parsed = JSON.parse(raw || '[]');
      changed = Array.isArray(parsed) ? parsed.filter(Boolean) : (typeof parsed === 'string' && parsed ? [parsed] : []);
    } catch {}
    const merged = [...new Set([...prev.shortcuts, ...changed])];
    saveLauncherState(dataDir, { shortcuts: merged, desktopEntries: prev.desktopEntries });
    return { shortcuts: merged, desktopEntries: prev.desktopEntries };
  }

  if (platform === 'linux' && !isWslEnvironment({ platform, env })) {
    const appsDir = join(home, '.local', 'share', 'applications');
    const changed = [];
    if (existsSync(appsDir)) {
      try {
        for (const name of readdirSync(appsDir)) {
          if (!/antigravity.*\.desktop$/i.test(name)) continue;
          const full = join(appsDir, name);
          const patched = patchDesktopEntry(readFileSync(full, 'utf8'));
          if (patched.changed) {
            writeFileSync(full, patched.content, 'utf8');
            changed.push(full);
          }
        }
      } catch {}
    }
    const merged = [...new Set([...prev.desktopEntries, ...changed])];
    saveLauncherState(dataDir, { shortcuts: prev.shortcuts, desktopEntries: merged });
    return { shortcuts: prev.shortcuts, desktopEntries: merged };
  }

  return prev;
}

export function restoreLaunchers({
  home = homedir(),
  dataDir = '',
  platform = process.platform,
  env = process.env,
  runPowerShell = defaultRunPowerShell
} = {}) {
  // Never strip --remote-debugging-port=0 while agy-powertools is still installed side-by-side.
  if (siblingCdpPluginInstalled(home)) return { preservedForSibling: true };
  const prev = readLauncherState(dataDir);
  if (platform === 'win32' && prev.shortcuts.length) {
    const existing = prev.shortcuts.filter(p => existsSync(p));
    if (existing.length) {
      const ps = [
        '$list = ConvertFrom-Json $env:AGY_LNK_TARGETS',
        '$ws = New-Object -ComObject WScript.Shell',
        'foreach ($p in $list) {',
        '  try {',
        '    $sc = $ws.CreateShortcut($p)',
        '    if ($sc.Arguments -match "--remote-debugging-port=0") {',
        '      $sc.Arguments = ($sc.Arguments -replace "(?:^|\\s+)--remote-debugging-port=0(?=\\s|$)", " ").Trim()',
        '      $sc.Save()',
        '    }',
        '  } catch {}',
        '}'
      ].join('; ');
      runPowerShell(ps, { ...env, AGY_LNK_TARGETS: JSON.stringify(existing) }, ['AGY_LNK_TARGETS']);
    }
  } else if (platform === 'linux' && prev.desktopEntries.length) {
    for (const full of prev.desktopEntries) {
      if (!existsSync(full)) continue;
      try {
        const unpatched = unpatchDesktopEntry(readFileSync(full, 'utf8'));
        if (unpatched.changed) writeFileSync(full, unpatched.content, 'utf8');
      } catch {}
    }
  }
  return { restored: true };
}
