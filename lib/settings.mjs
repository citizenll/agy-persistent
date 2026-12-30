import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteJson } from './atomic-fs.mjs';

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  directSend: true,
  promptPrediction: false,
  showElapsedPill: true,
  autoCheckUpdates: true,
  autoInstallUpdates: true,
  updateChannel: 'stable',
  language: 'auto'
});

export function normalizeLanguage(raw, fallback = 'auto') {
  const val = String(raw || '').trim();
  if (val === 'auto') return 'auto';
  if (/^zh[-_](?:tw|hk|mo|hant)/i.test(val)) return 'zh-TW';
  if (/^zh/i.test(val)) return 'zh-CN';
  if (/^en/i.test(val)) return 'en';
  return fallback;
}

export function resolveEffectiveLanguage(settingLang = 'auto', hostLocale = '') {
  const norm = normalizeLanguage(settingLang, 'auto');
  if (norm !== 'auto') return norm;
  const hostNorm = normalizeLanguage(hostLocale, '');
  if (hostNorm && hostNorm !== 'auto') return hostNorm;
  const envLocale = String(process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || '').trim();
  const envNorm = normalizeLanguage(envLocale, '');
  if (envNorm && envNorm !== 'auto') return envNorm;
  try {
    const intlLocale = Intl.DateTimeFormat().resolvedOptions().locale;
    const intlNorm = normalizeLanguage(intlLocale, '');
    if (intlNorm && intlNorm !== 'auto') return intlNorm;
  } catch {}
  return 'zh-CN';
}

export function sanitizeSettings(raw = {}, base = DEFAULT_SETTINGS) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const channel = src.updateChannel === 'beta' ? 'beta' : (base.updateChannel === 'beta' ? 'beta' : 'stable');
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : base.enabled !== false,
    directSend: typeof src.directSend === 'boolean' ? src.directSend : base.directSend !== false,
    promptPrediction: typeof src.promptPrediction === 'boolean' ? src.promptPrediction : Boolean(base.promptPrediction),
    showElapsedPill: typeof src.showElapsedPill === 'boolean' ? src.showElapsedPill : base.showElapsedPill !== false,
    autoCheckUpdates: typeof src.autoCheckUpdates === 'boolean' ? src.autoCheckUpdates : base.autoCheckUpdates !== false,
    autoInstallUpdates: typeof src.autoInstallUpdates === 'boolean' ? src.autoInstallUpdates : base.autoInstallUpdates !== false,
    updateChannel: channel,
    language: Object.hasOwn(src, 'language') ? normalizeLanguage(src.language, 'auto') : (base.language || 'auto')
  };
}

export function createSettingsStore(dataDir) {
  const filePath = join(dataDir, 'settings.json');
  const backupPath = join(dataDir, 'settings.json.bak');
  let cached = null;

  function load() {
    for (const candidate of [filePath, backupPath]) {
      if (!existsSync(candidate)) continue;
      try {
        const raw = readFileSync(candidate, 'utf8').replace(/^\uFEFF/, '');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          cached = sanitizeSettings(parsed, DEFAULT_SETTINGS);
          return cached;
        }
      } catch {
        continue;
      }
    }
    cached = { ...DEFAULT_SETTINGS };
    return cached;
  }

  function get() {
    if (!cached) load();
    return { ...cached };
  }

  function set(patch) {
    const current = get();
    const next = sanitizeSettings({ ...current, ...(patch && typeof patch === 'object' ? patch : {}) }, current);
    atomicWriteJson(filePath, next, { mode: 0o600 });
    try { copyFileSync(filePath, backupPath); } catch {}
    cached = next;
    return { ...next };
  }

  function reload() {
    cached = null;
    return get();
  }

  return { get, set, reload, filePath };
}
