import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteJson } from './atomic-fs.mjs';
import { PACKAGE_ID, releaseName } from './package.mjs';
import { createProxyAwareFetcher } from './proxy-fetch.mjs';

export function createUpdateFetcher({ env = process.env, fallback = fetch, getProxies } = {}) {
  return createProxyAwareFetcher({ env, fallback, ...(getProxies ? { getProxies } : {}) });
}

export function projectInfo() {
  let config = {};
  try { config = JSON.parse(readFileSync(new URL('../project.json', import.meta.url), 'utf8')) || {}; } catch {}
  return {
    name: typeof config.name === 'string' && config.name.trim() ? config.name.trim().slice(0, 80) : 'Agy Persistent',
    githubUrl: typeof config.githubUrl === 'string' ? config.githubUrl : ''
  };
}

export function githubRepository(url) {
  try {
    const value = new URL(url);
    const match = value.pathname.match(/^\/([\w.-]+)\/([\w.-]+?)\/?$/);
    const repo = match?.[2].replace(/\.git$/, '');
    if (
      value.protocol === 'https:' &&
      value.hostname === 'github.com' &&
      !value.port && !value.username && !value.password && !value.search && !value.hash &&
      match && repo
    ) {
      return { owner: match[1], repo };
    }
  } catch {}
  return null;
}

function parseVersion(value) {
  if (typeof value !== 'string') return null;
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value);
  if (match?.[4]?.split('.').some(id => /^0\d+$/.test(id))) return null;
  return match;
}

function compareNumeric(a, b) {
  if (a.length !== b.length) return a.length > b.length ? 1 : -1;
  return a === b ? 0 : (a > b ? 1 : -1);
}

export function normalizeUpdateChannel(channel) {
  return channel === 'beta' ? 'beta' : 'stable';
}

export function compareVersions(a, b) {
  const x = parseVersion(a), y = parseVersion(b);
  if (!x || !y) return null;
  for (let i = 1; i <= 3; i++) {
    const order = compareNumeric(x[i], y[i]);
    if (order) return order;
  }
  if (!x[4] && !y[4]) return 0;
  if (!x[4]) return 1;
  if (!y[4]) return -1;
  const left = x[4].split('.'), right = y[4].split('.');
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    if (left[i] === undefined) return -1;
    if (right[i] === undefined) return 1;
    if (left[i] === right[i]) continue;
    const ln = /^\d+$/.test(left[i]), rn = /^\d+$/.test(right[i]);
    if (ln && rn) return compareNumeric(left[i], right[i]);
    if (ln !== rn) return ln ? -1 : 1;
    return left[i] > right[i] ? 1 : -1;
  }
  return 0;
}

export const isPackageVersion = ver => typeof ver === 'string' && /^\d/.test(ver) && !ver.includes('+') && Boolean(parseVersion(ver));

export function isSameMajorVersion(current, next) {
  const parseMajor = v => String(v || '').trim().match(/^v?(0|[1-9]\d*)\.\d+\.\d+/)?.[1] ?? null;
  const a = parseMajor(current), b = parseMajor(next);
  return a !== null && b !== null && a === b;
}

const TOTAL_CHECK_TIMEOUT_MS = 18000;
const API_CHECK_TIMEOUT_MS = 11000;
const MAX_CHECKSUM_BYTES = 4096;
const MAX_ATOM_FEED_BYTES = 512 * 1024;
const isTransientStatus = s => s === 403 || s === 408 || s === 429 || s >= 500;
const drainBody = res => Promise.resolve(res?.body?.cancel?.()).catch(() => {});

function headerValue(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return headers.get(name) || '';
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return Array.isArray(v) ? (v[0] || '') : String(v || '');
  }
  return '';
}

function isAssetStorageUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return u.protocol === 'https:' && !u.port && !u.username && !u.password &&
      u.hostname.endsWith('.githubusercontent.com') && u.hostname.length > '.githubusercontent.com'.length;
  } catch {
    return false;
  }
}

function isAllowedDownloadUrl(rawUrl, repo) {
  if (isAssetStorageUrl(rawUrl)) return true;
  try {
    const u = new URL(rawUrl);
    return u.protocol === 'https:' && !u.port && !u.username && !u.password &&
      u.hostname === 'github.com' &&
      u.pathname.toLowerCase().startsWith(`/${repo.owner}/${repo.repo}/releases/download/`.toLowerCase());
  } catch {
    return false;
  }
}

async function readTextLimited(res, maxBytes) {
  const rawLen = headerValue(res.headers, 'content-length').trim();
  if (rawLen) {
    const len = Number(rawLen);
    if (!Number.isFinite(len) || len < 0 || len > maxBytes) { await drainBody(res); return null; }
  }
  if (res?.body && typeof res.body[Symbol.asyncIterator] === 'function') {
    const chunks = [];
    let size = 0;
    for await (const chunk of res.body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if ((size += buf.length) > maxBytes) return null;
      chunks.push(buf);
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  const text = typeof res?.text === 'function' ? await res.text() : '';
  return Buffer.byteLength(text, 'utf8') <= maxBytes ? text : null;
}

async function fetchChecksumText({ checksumUrl, headers, remainingMs, doFetch, repo }) {
  let url = checksumUrl;
  for (let hop = 0; hop <= 3; hop++) {
    const budget = remainingMs();
    if (budget <= 0) return { status: 'transient' };
    const res = await doFetch(url, { headers, signal: AbortSignal.timeout(budget), timeoutMs: budget, redirect: 'manual' });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = headerValue(res.headers, 'location');
      await drainBody(res);
      let next;
      try { next = loc ? new URL(loc, url).toString() : ''; } catch { return { status: 'invalid' }; }
      if (!next || !isAllowedDownloadUrl(next, repo)) return { status: 'invalid' };
      url = next;
      continue;
    }
    if (res.ok && (!res.url || isAllowedDownloadUrl(res.url, repo))) {
      const text = await readTextLimited(res, MAX_CHECKSUM_BYTES);
      return typeof text === 'string' ? { status: 'ok', text } : { status: 'invalid' };
    }
    const status = res.status;
    await drainBody(res);
    return isTransientStatus(status) ? { status: 'transient' } : { status: 'invalid' };
  }
  return { status: 'invalid' };
}

async function probeAssetAvailable({ assetUrl, headers, remainingMs, doFetch, repo }) {
  let url = assetUrl;
  let method = 'HEAD';
  for (let hop = 0; hop <= 3; hop++) {
    let budget = remainingMs();
    if (budget <= 0) return { status: 'transient' };
    let res;
    if (method === 'HEAD') {
      const headBudget = Math.min(4000, Math.max(1, Math.floor(budget / 2)));
      try {
        res = await doFetch(url, { method, headers, signal: AbortSignal.timeout(headBudget), timeoutMs: headBudget, redirect: 'manual' });
      } catch {
        method = 'GET';
      }
      if (res) {
        await drainBody(res);
        if (res.url && !isAllowedDownloadUrl(res.url, repo)) return { status: 'invalid' };
        if ([405, 501].includes(res.status)) method = 'GET';
      }
    }
    if (method === 'GET') {
      budget = remainingMs();
      if (budget <= 0) return { status: 'transient' };
      res = await doFetch(url, { method, headers: { ...headers, Range: 'bytes=0-0' }, signal: AbortSignal.timeout(budget), timeoutMs: budget, redirect: 'manual' });
      await drainBody(res);
      if (res.url && !isAllowedDownloadUrl(res.url, repo)) return { status: 'invalid' };
    }
    if (isTransientStatus(res.status)) return { status: 'transient' };
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = headerValue(res.headers, 'location');
      let next;
      try { next = loc ? new URL(loc, url).toString() : ''; } catch { return { status: 'invalid' }; }
      if (!next || !isAllowedDownloadUrl(next, repo)) return { status: 'invalid' };
      if (method === 'HEAD' && isAssetStorageUrl(next)) return { status: 'ok' };
      url = next;
      continue;
    }
    if (res.status === 200 || (method === 'GET' && res.status === 206)) return { status: 'ok' };
    return { status: 'invalid' };
  }
  return { status: 'invalid' };
}

async function checkForUpdatesViaWeb({ repo, currentVersion, doFetch, remainingMs }) {
  const latestUrl = `https://github.com/${repo.owner}/${repo.repo}/releases/latest`;
  const headers = { 'User-Agent': `${PACKAGE_ID}/${currentVersion}` };
  const headBudget = remainingMs();
  if (headBudget <= 0) return null;
  const headRes = await doFetch(latestUrl, { method: 'HEAD', headers, signal: AbortSignal.timeout(headBudget), timeoutMs: headBudget, redirect: 'manual' });
  await drainBody(headRes);
  if (headRes.status === 404) return { status: 'no-release', currentVersion };
  if (isTransientStatus(headRes.status)) return null;
  const rawTarget = [301, 302, 303, 307, 308].includes(headRes.status)
    ? headerValue(headRes.headers, 'location')
    : (headRes.status === 200 && headRes.url && headRes.url !== latestUrl ? headRes.url : '');
  let target;
  try { target = rawTarget ? new URL(rawTarget, latestUrl) : null; } catch { return null; }
  if (!target || target.protocol !== 'https:' || target.hostname !== 'github.com' || target.port || target.username || target.password || target.search || target.hash) {
    return null;
  }
  const cleanPath = target.pathname.replace(/\/+$/, '');
  if (cleanPath.toLowerCase() === `/${repo.owner}/${repo.repo}/releases`.toLowerCase()) {
    return { status: 'no-release', currentVersion };
  }
  const tagMatch = cleanPath.match(/^\/([^/]+)\/([^/]+)\/releases\/tag\/([^/]+)$/);
  if (!tagMatch || tagMatch[1].toLowerCase() !== repo.owner.toLowerCase() || tagMatch[2].toLowerCase() !== repo.repo.toLowerCase()) {
    return null;
  }
  let tag;
  try { tag = decodeURIComponent(tagMatch[3]); } catch { return null; }
  if (!tag || /[\\/]|\.\./.test(tag)) return null;
  const comparison = compareVersions(tag, currentVersion);
  if (comparison === null || !/^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag)) {
    return { status: 'unsupported-release', currentVersion };
  }
  const version = tag.replace(/^v/, '');
  const releaseUrl = `https://github.com/${repo.owner}/${repo.repo}/releases/tag/${encodeURIComponent(tag)}`;
  if (comparison <= 0) {
    return { status: 'current', currentVersion, version, releaseUrl, notes: '', canInstall: false, asset: undefined };
  }
  const packageName = releaseName(version);
  const base = `https://github.com/${repo.owner}/${repo.repo}/releases/download/${encodeURIComponent(tag)}/`;
  const assetUrl = base + encodeURIComponent(packageName);
  const checksumUrl = base + encodeURIComponent(packageName + '.sha256');
  const checksumRes = await fetchChecksumText({ checksumUrl, headers, remainingMs, doFetch, repo });
  if (checksumRes.status === 'transient') return null;
  const match = checksumRes.status === 'ok' ? checksumRes.text.trim().match(/^([a-f0-9]{64})\s+\*?([^\r\n]+)$/i) : null;
  const digest = match?.[2] === packageName ? match[1].toLowerCase() : undefined;
  let assetAvailable = false;
  if (digest) {
    const assetRes = await probeAssetAvailable({ assetUrl, headers, remainingMs, doFetch, repo });
    if (assetRes.status === 'transient') return null;
    assetAvailable = assetRes.status === 'ok';
  }
  const canInstall = Boolean(digest && assetAvailable);
  return {
    status: 'available',
    currentVersion,
    version,
    releaseUrl,
    notes: '',
    canInstall,
    asset: canInstall ? { name: packageName, url: assetUrl, sha256: digest, checksumUrl } : undefined
  };
}

function extractAtomReleaseTags(cleanXml, repo) {
  const ownerLower = repo.owner.toLowerCase(), repoLower = repo.repo.toLowerCase();
  const tags = [];
  const linkRe = /<link\b[^<>]*>/gi;
  let linkMatch;
  while ((linkMatch = linkRe.exec(cleanXml))) {
    const attrRe = /\s([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let attrMatch;
    while ((attrMatch = attrRe.exec(linkMatch[0]))) {
      if (attrMatch[1].toLowerCase() !== 'href') continue;
      const rawHref = attrMatch[2] ?? attrMatch[3] ?? '';
      if (!rawHref || /\s/.test(rawHref)) continue;
      let target;
      try { target = new URL(rawHref); } catch { continue; }
      if (target.protocol !== 'https:' || target.hostname !== 'github.com' || target.port || target.username || target.password || target.search || target.hash) continue;
      const tagMatch = target.pathname.match(/^\/([^/]+)\/([^/]+)\/releases\/tag\/([^/]+)$/);
      if (!tagMatch || tagMatch[1].toLowerCase() !== ownerLower || tagMatch[2].toLowerCase() !== repoLower) continue;
      let tag;
      try { tag = decodeURIComponent(tagMatch[3]); } catch { continue; }
      if (!tag || /[\\/]|\.\./.test(tag)) continue;
      tags.push(tag);
      break;
    }
  }
  return tags;
}

async function checkForBetaUpdatesViaAtom({ repo, currentVersion, doFetch, remainingMs }) {
  const atomUrl = `https://github.com/${repo.owner}/${repo.repo}/releases.atom`;
  const headers = { 'User-Agent': `${PACKAGE_ID}/${currentVersion}` };
  const budget = remainingMs();
  if (budget <= 0) return null;
  const res = await doFetch(atomUrl, {
    headers: { Accept: 'application/atom+xml, application/xml;q=0.9, */*;q=0.8', ...headers },
    signal: AbortSignal.timeout(budget),
    timeoutMs: budget,
    redirect: 'error'
  });
  if (res.redirected) { await drainBody(res); return null; }
  if (res.status === 404) { await drainBody(res); return { status: 'no-release', currentVersion }; }
  if (!(res?.ok ?? (res?.status >= 200 && res?.status < 300)) || isTransientStatus(res.status)) {
    await drainBody(res);
    return null;
  }
  const xml = await readTextLimited(res, MAX_ATOM_FEED_BYTES);
  if (typeof xml !== 'string') return null;
  let bestTag = null;
  for (const tag of extractAtomReleaseTags(xml, repo)) {
    if (!parseVersion(tag)) continue;
    if (!bestTag || compareVersions(tag, bestTag) > 0) bestTag = tag;
  }
  if (!bestTag) return /<(?:[a-z0-9_-]+:)?feed\b/i.test(xml) ? { status: 'no-release', currentVersion } : null;
  const comparison = compareVersions(bestTag, currentVersion);
  if (comparison === null) return { status: 'unsupported-release', currentVersion };
  const version = bestTag.replace(/^v/i, '');
  const prerelease = Boolean(parseVersion(bestTag)?.[4]);
  const releaseUrl = `https://github.com/${repo.owner}/${repo.repo}/releases/tag/${encodeURIComponent(bestTag)}`;
  if (comparison <= 0) {
    return { status: 'current', currentVersion, version, prerelease, releaseUrl, notes: '', canInstall: false, asset: undefined };
  }
  const packageName = releaseName(version);
  const base = `https://github.com/${repo.owner}/${repo.repo}/releases/download/${encodeURIComponent(bestTag)}/`;
  const assetUrl = base + encodeURIComponent(packageName);
  const checksumUrl = base + encodeURIComponent(packageName + '.sha256');
  let digest, assetAvailable = false;
  if (isPackageVersion(version)) {
    const checksumRes = await fetchChecksumText({ checksumUrl, headers, remainingMs, doFetch, repo });
    if (checksumRes.status === 'transient') return null;
    const match = checksumRes.status === 'ok' ? checksumRes.text.trim().match(/^([a-f0-9]{64})\s+\*?([^\r\n]+)$/i) : null;
    digest = match?.[2] === packageName ? match[1].toLowerCase() : undefined;
    if (digest) {
      const assetRes = await probeAssetAvailable({ assetUrl, headers, remainingMs, doFetch, repo });
      if (assetRes.status === 'transient') return null;
      assetAvailable = assetRes.status === 'ok';
    }
  }
  const canInstall = Boolean(isPackageVersion(version) && digest && assetAvailable);
  return {
    status: 'available',
    currentVersion,
    version,
    prerelease,
    releaseUrl,
    notes: '',
    canInstall,
    asset: canInstall ? { name: packageName, url: assetUrl, sha256: digest, checksumUrl } : undefined
  };
}

export async function checkForUpdates({
  currentVersion,
  project = projectInfo(),
  fetcher,
  channel: requestedChannel
} = {}) {
  const channel = normalizeUpdateChannel(requestedChannel);
  const baseResult = { currentVersion, channel, prerelease: false };
  const repo = githubRepository(project.githubUrl);
  if (!project.githubUrl) return { ...baseResult, status: 'unconfigured' };
  if (!repo) return { ...baseResult, status: 'invalid-config' };
  const doFetch = fetcher || createUpdateFetcher();
  const deadline = Date.now() + TOTAL_CHECK_TIMEOUT_MS;
  const remainingMs = () => Math.max(0, deadline - Date.now());
  const apiUrl = `https://api.github.com/repos/${repo.owner}/${repo.repo}/releases` + (channel === 'beta' ? '?per_page=10' : '/latest');
  const response = await doFetch(apiUrl, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': `${PACKAGE_ID}/${currentVersion}` },
    signal: AbortSignal.timeout(API_CHECK_TIMEOUT_MS),
    timeoutMs: API_CHECK_TIMEOUT_MS,
    redirect: 'error'
  });
  if (response.redirected || (response.url && response.url !== apiUrl)) {
    await drainBody(response);
    throw new Error('更新检查跳转地址无效');
  }
  if (response.status === 404) {
    await drainBody(response);
    return { ...baseResult, status: 'no-release' };
  }
  if (response.status === 403 || response.status === 429) {
    await drainBody(response);
    if (remainingMs() > 0) {
      try {
        const fallback = channel === 'beta'
          ? await checkForBetaUpdatesViaAtom({ repo, currentVersion, doFetch, remainingMs })
          : await checkForUpdatesViaWeb({ repo, currentVersion, doFetch, remainingMs });
        if (fallback) return { ...baseResult, ...fallback };
      } catch {}
    }
    return { ...baseResult, status: 'rate-limited' };
  }
  if (response.status !== 200) {
    await drainBody(response);
    throw new Error('更新服务暂时不可用');
  }
  const content = await readTextLimited(response, 1024 * 1024);
  if (content === null) throw new Error('更新信息过大');
  const payload = JSON.parse(content);
  let release = payload;
  if (channel === 'beta') {
    if (!Array.isArray(payload)) throw new Error('更新信息格式无效');
    release = null;
    for (const item of payload) {
      if (item?.draft || !parseVersion(item?.tag_name)) continue;
      if (!release || compareVersions(item.tag_name, release.tag_name) > 0) release = item;
    }
    if (!release) return { ...baseResult, status: 'no-release' };
  }
  const comparison = compareVersions(release?.tag_name, currentVersion);
  if (comparison === null || release.draft || (channel === 'stable' && (release.prerelease || parseVersion(release.tag_name)[4]))) {
    return { ...baseResult, status: 'unsupported-release' };
  }
  const version = release.tag_name.replace(/^v/, '');
  const packageName = releaseName(version);
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const asset = assets.find(item => item?.name === packageName && item.state === 'uploaded');
  const checksum = assets.find(item => item?.name === packageName + '.sha256' && item.state === 'uploaded');
  const base = `https://github.com/${repo.owner}/${repo.repo}/releases/download/${encodeURIComponent(release.tag_name)}/`;
  const digest = asset?.digest?.match?.(/^sha256:([a-f0-9]{64})$/i)?.[1]?.toLowerCase();
  return {
    ...baseResult,
    status: comparison > 0 ? 'available' : 'current',
    version,
    prerelease: Boolean(release.prerelease || parseVersion(release.tag_name)[4]),
    releaseUrl: `https://github.com/${repo.owner}/${repo.repo}/releases/tag/${encodeURIComponent(release.tag_name)}`,
    notes: typeof release.body === 'string' ? release.body.slice(0, 12000) : '',
    canInstall: isPackageVersion(version) && Boolean(asset) && Boolean(digest || checksum),
    asset: asset ? {
      name: packageName,
      url: base + encodeURIComponent(packageName),
      sha256: digest,
      checksumUrl: checksum ? base + encodeURIComponent(checksum.name) : undefined
    } : undefined
  };
}

const DEFAULT_UPDATE_CHECK_TTL_MS = 6 * 60 * 60 * 1000;
const UNINSTALLABLE_UPDATE_TTL_MS = 15 * 60 * 1000;

export function createUpdateCheckStore(
  directory,
  { now = () => Date.now(), check = checkForUpdates, ttlMs = DEFAULT_UPDATE_CHECK_TTL_MS } = {}
) {
  const filePath = join(directory, 'update-check.json');
  let channel = 'stable';
  let inflight = null;

  function readCached() {
    if (!existsSync(filePath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  function isFresh(record, currentVersion, targetChannel) {
    if (!record || record.channel !== targetChannel || record.currentVersion !== currentVersion) return false;
    if (!Number.isFinite(record.checkedAt)) return false;
    if (record.version && compareVersions(currentVersion, record.version) >= 0 && record.status === 'available') return false;
    const effectiveTtl = record.status === 'available' && !record.canInstall ? UNINSTALLABLE_UPDATE_TTL_MS : ttlMs;
    return now() - record.checkedAt < effectiveTtl;
  }

  return {
    setChannel(next) {
      channel = normalizeUpdateChannel(next);
    },
    peek(currentVersion) {
      const cached = readCached();
      if (!cached || cached.channel !== channel) return null;
      if (cached.version && currentVersion && compareVersions(currentVersion, cached.version) >= 0 && cached.status === 'available') {
        return { status: 'current', currentVersion, version: currentVersion, channel, canInstall: false };
      }
      return cached;
    },
    async check({ currentVersion, force = false, channel: overrideChannel } = {}) {
      const targetChannel = normalizeUpdateChannel(overrideChannel ?? channel);
      if (!force) {
        const cached = readCached();
        if (isFresh(cached, currentVersion, targetChannel)) return cached;
      }
      if (inflight) return inflight;
      inflight = (async () => {
        const res = await check({ currentVersion, channel: targetChannel });
        const stamped = { ...res, checkedAt: now() };
        try { atomicWriteJson(filePath, stamped, { mode: 0o600 }); } catch {}
        return stamped;
      })().finally(() => { inflight = null; });
      return inflight;
    }
  };
}
