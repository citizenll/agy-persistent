import { homedir } from 'node:os';
import { join, win32, posix } from 'node:path';
import { isWindowsHostedWsl, resolveWslWindowsAppData } from './wsl.mjs';

export const PLUGIN_ID = 'agy-persistent';

export function antigravityUserDataDir({
  platform = process.platform,
  env = process.env,
  home = homedir(),
  wsl,
  resolveWslAppData = resolveWslWindowsAppData
} = {}) {
  if (env.ANTIGRAVITY_USER_DATA_DIR) return env.ANTIGRAVITY_USER_DATA_DIR;
  const pathMod = platform === 'win32' ? win32 : posix;
  if (platform === 'win32') return pathMod.join(env.APPDATA || pathMod.join(home, 'AppData', 'Roaming'), 'Antigravity');
  if (platform === 'darwin') return pathMod.join(home, 'Library', 'Application Support', 'Antigravity');
  const inWsl = typeof wsl === 'boolean' ? wsl : isWindowsHostedWsl({ platform, env });
  if (inWsl) {
    const winAppData = resolveWslAppData({ env });
    if (winAppData) return posix.join(winAppData, 'Antigravity');
  }
  return pathMod.join(env.XDG_CONFIG_HOME || pathMod.join(home, '.config'), 'Antigravity');
}

export function devToolsPortFile(options = {}) {
  const env = options.env || process.env;
  const pathMod = options.platform === 'win32' || (!options.platform && process.platform === 'win32') ? win32 : posix;
  return options.portFile
    || env.ANTIGRAVITY_CDP_PORT_FILE
    || env.AGY_BROWSER_ACTIVE_PORT_FILE
    || pathMod.join(antigravityUserDataDir(options), 'DevToolsActivePort');
}

export function getAppDataDir({ home = homedir(), env = process.env } = {}) {
  if (env?.AGY_APP_DATA_DIR) return env.AGY_APP_DATA_DIR;
  return join(home, '.gemini', 'antigravity');
}

export function pluginDataDir({ home = homedir(), env = process.env } = {}) {
  const fromEnv = String(env?.AGY_PERSISTENT_DATA_DIR || env?.PLUGIN_DATA || '').trim();
  if (fromEnv) return fromEnv;
  return join(getAppDataDir({ home, env }), 'plugin_data', PLUGIN_ID);
}
