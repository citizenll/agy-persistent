import { execFile } from 'node:child_process';
import { readFile as fsReadFile } from 'node:fs/promises';
import https from 'node:https';
import net from 'node:net';
import { win32 as win32Path } from 'node:path';
import { Readable } from 'node:stream';
import tls from 'node:tls';
import { promisify } from 'node:util';
import { isWslEnvironment } from './wsl.mjs';

const execFileAsync = promisify(execFile);
const WIN_INET_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const ENV_PROXY_KEYS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'];
const SYSTEM_PROXY_CACHE_TTL_MS = 30_000;

let cachedProxyPromise = null;
let cachedProxyExpiresAt = 0;

function defaultPort(proto) {
  if (proto === 'https:') return 443;
  if (proto === 'socks5:' || proto === 'socks5h:') return 1080;
  return 80;
}

export function normalizeProxyCandidate(raw, defaultProtocol = 'http:') {
  if (typeof raw !== 'string') return null;
  let val = raw.trim();
  if (!val || val.length > 320 || /[\x00-\x1f\x7f\s]/.test(val)) return null;
  if (/^socks:\/\//i.test(val)) val = `socks5://${val.slice(8)}`;
  else if (!val.includes('://')) val = `${defaultProtocol}//${val}`;
  let parsed;
  try { parsed = new URL(val); } catch { return null; }
  if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(parsed.protocol)) return null;
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) return null;
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!host || host === '0.0.0.0' || host === '::') return null;
  const port = parsed.port ? Number(parsed.port) : defaultPort(parsed.protocol);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return {
    url: parsed.toString().replace(/\/$/, ''),
    protocol: parsed.protocol,
    host,
    port,
    username: parsed.username ? decodeURIComponent(parsed.username) : '',
    password: parsed.password ? decodeURIComponent(parsed.password) : ''
  };
}

export function parseWindowsRegProxy(stdout = '') {
  const text = String(stdout || '');
  const enableMatch = text.match(/^[ \t]+ProxyEnable[ \t]+REG_\w+[ \t]+([^\r\n]+?)[ \t]*$/im);
  if (!enableMatch) return [];
  const rawEnable = enableMatch[1].trim();
  const enabled = /^0x/i.test(rawEnable) ? Number.parseInt(rawEnable, 16) : Number.parseInt(rawEnable, 10);
  if (enabled !== 1) return [];
  const server = text.match(/^[ \t]+ProxyServer[ \t]+REG_\w+[ \t]+([^\r\n]+?)[ \t]*$/im)?.[1]?.trim() || '';
  if (!server) return [];
  if (!server.includes('=')) {
    const single = normalizeProxyCandidate(server, 'http:');
    return single ? [single] : [];
  }
  const out = [];
  for (const part of server.split(';')) {
    const m = part.trim().match(/^([a-z0-9]+)\s*=\s*(.+)$/i);
    if (!m) continue;
    const scheme = m[1].toLowerCase();
    if (scheme === 'https' || scheme === 'http') {
      const cand = normalizeProxyCandidate(m[2], 'http:');
      if (cand) out.push(cand);
    } else if (/^socks(?:5h?)?$/.test(scheme)) {
      const cand = normalizeProxyCandidate(m[2], 'socks5:');
      if (cand) out.push(cand);
    }
  }
  return out;
}

export function parseMacScutilProxy(stdout = '') {
  const map = Object.create(null);
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const m = line.match(/^[ \t]*([A-Za-z][A-Za-z0-9_]*)[ \t]*:[ \t]*(.+?)[ \t]*$/);
    if (m && !m[2].startsWith('<')) map[m[1]] = m[2];
  }
  const out = [];
  if (map.HTTPSEnable === '1' && map.HTTPSProxy && map.HTTPSPort) {
    const c = normalizeProxyCandidate(`${map.HTTPSProxy}:${map.HTTPSPort}`, 'http:');
    if (c) out.push(c);
  }
  if (map.HTTPEnable === '1' && map.HTTPProxy && map.HTTPPort) {
    const c = normalizeProxyCandidate(`${map.HTTPProxy}:${map.HTTPPort}`, 'http:');
    if (c) out.push(c);
  }
  if (map.SOCKSEnable === '1' && map.SOCKSProxy && map.SOCKSPort) {
    const c = normalizeProxyCandidate(`${map.SOCKSProxy}:${map.SOCKSPort}`, 'socks5:');
    if (c) out.push(c);
  }
  return out;
}

async function readWslHostIp() {
  try {
    const text = await fsReadFile('/etc/resolv.conf', 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const m = line.replace(/#.*$/, '').trim().match(/^nameserver\s+(\d{1,3}(?:\.\d{1,3}){3})$/);
      if (m && !m[1].startsWith('127.') && m[1] !== '0.0.0.0') return m[1];
    }
  } catch {}
  return '';
}

export async function detectProxyCandidates({
  platform = process.platform,
  env = process.env,
  timeoutMs = 1000
} = {}) {
  const list = [];
  const seen = new Set();
  const push = item => {
    if (!item) return;
    const key = `${item.protocol}//${item.host.toLowerCase()}:${item.port}`;
    if (!seen.has(key)) {
      seen.add(key);
      list.push(item);
    }
  };

  for (const key of ENV_PROXY_KEYS) {
    const raw = env?.[key];
    if (typeof raw === 'string' && raw.trim()) {
      push(normalizeProxyCandidate(raw, 'http:'));
    }
  }

  try {
    if (platform === 'win32') {
      const sysRoot = String(env?.SystemRoot || env?.SYSTEMROOT || '').trim();
      const regExe = sysRoot ? win32Path.join(sysRoot, 'System32', 'reg.exe') : 'reg.exe';
      const { stdout } = await execFileAsync(regExe, ['query', WIN_INET_KEY], {
        timeout: timeoutMs,
        windowsHide: true,
        encoding: 'utf8'
      });
      for (const item of parseWindowsRegProxy(stdout)) push(item);
    } else if (platform === 'darwin') {
      const { stdout } = await execFileAsync('/usr/sbin/scutil', ['--proxy'], {
        timeout: timeoutMs,
        encoding: 'utf8'
      });
      for (const item of parseMacScutilProxy(stdout)) push(item);
    } else if (platform === 'linux' && isWslEnvironment({ platform, env })) {
      const { stdout } = await execFileAsync('reg.exe', ['query', WIN_INET_KEY], {
        timeout: timeoutMs,
        encoding: 'utf8'
      }).catch(() => ({ stdout: '' }));
      const hostIp = await readWslHostIp();
      for (const item of parseWindowsRegProxy(stdout)) {
        push(item);
        if (hostIp && (item.host === '127.0.0.1' || item.host === 'localhost')) {
          push({ ...item, host: hostIp, url: `${item.protocol}//${hostIp}:${item.port}` });
        }
      }
    }
  } catch {}

  return list;
}

function getCachedProxyCandidates(env = process.env) {
  if (env?.NODE_TEST_CONTEXT) return Promise.resolve([]);
  if (cachedProxyPromise && Date.now() < cachedProxyExpiresAt) return cachedProxyPromise;
  cachedProxyExpiresAt = Date.now() + SYSTEM_PROXY_CACHE_TTL_MS;
  cachedProxyPromise = detectProxyCandidates({ env }).catch(() => []);
  return cachedProxyPromise;
}

function openHttpConnectTunnel(proxy, targetHost, targetPort, connectTimeoutMs, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const rawSocket = proxy.protocol === 'https:'
      ? tls.connect({ host: proxy.host, port: proxy.port, servername: net.isIP(proxy.host) ? undefined : proxy.host })
      : net.connect({ host: proxy.host, port: proxy.port });
    rawSocket.setNoDelay(true);

    const fail = err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try { rawSocket.destroy(); } catch {}
      reject(err);
    };
    const onAbort = () => fail(signal?.reason || new Error('Proxy connect aborted'));
    const timer = setTimeout(() => fail(new Error('Proxy CONNECT timeout')), connectTimeoutMs);

    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    rawSocket.once('error', fail);

    const readyEvent = proxy.protocol === 'https:' ? 'secureConnect' : 'connect';
    rawSocket.once(readyEvent, () => {
      const hostPort = `${targetHost}:${targetPort}`;
      const lines = [
        `CONNECT ${hostPort} HTTP/1.1`,
        `Host: ${hostPort}`,
        'Proxy-Connection: Keep-Alive'
      ];
      if (proxy.username || proxy.password) {
        const auth = Buffer.from(`${proxy.username}:${proxy.password}`, 'utf8').toString('base64');
        lines.push(`Proxy-Authorization: Basic ${auth}`);
      }
      lines.push('', '');
      rawSocket.write(lines.join('\r\n'));

      let buf = Buffer.alloc(0);
      const onData = chunk => {
        buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
        const headerEnd = buf.indexOf('\r\n\r\n');
        if (headerEnd < 0) {
          if (buf.length > 16384) fail(new Error('Proxy CONNECT header too large'));
          return;
        }
        rawSocket.off('data', onData);
        const headText = buf.subarray(0, headerEnd).toString('latin1');
        const statusLine = headText.split('\r\n', 1)[0] || '';
        const statusMatch = statusLine.match(/^HTTP\/1\.[01]\s+(\d{3})/i);
        const code = statusMatch ? Number(statusMatch[1]) : 0;
        if (code !== 200) {
          fail(new Error(`Proxy CONNECT failed (${code || statusLine})`));
          return;
        }
        const leftover = buf.subarray(headerEnd + 4);
        if (leftover.length) rawSocket.unshift(leftover);
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        rawSocket.off('error', fail);
        resolve(rawSocket);
      };
      rawSocket.on('data', onData);
    });
  });
}

function openSocks5Tunnel(proxy, targetHost, targetPort, connectTimeoutMs, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const sock = net.connect({ host: proxy.host, port: proxy.port });
    sock.setNoDelay(true);

    const fail = err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try { sock.destroy(); } catch {}
      reject(err);
    };
    const onAbort = () => fail(signal?.reason || new Error('SOCKS5 aborted'));
    const timer = setTimeout(() => fail(new Error('SOCKS5 connect timeout')), connectTimeoutMs);

    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    sock.once('error', fail);

    let stage = 0;
    let buf = Buffer.alloc(0);
    const tryParse = () => {
      if (stage === 0) {
        if (buf.length < 2) return;
        if (buf[0] !== 0x05 || buf[1] !== 0x00) {
          fail(new Error('SOCKS5 auth method unsupported'));
          return;
        }
        buf = buf.subarray(2);
        stage = 1;
        const domainBytes = Buffer.from(targetHost, 'ascii');
        const req = Buffer.alloc(7 + domainBytes.length);
        req[0] = 0x05;
        req[1] = 0x01;
        req[2] = 0x00;
        req[3] = 0x03;
        req[4] = domainBytes.length;
        domainBytes.copy(req, 5);
        req.writeUInt16BE(targetPort, 5 + domainBytes.length);
        sock.write(req);
      }
      if (stage === 1) {
        if (buf.length < 5) return;
        if (buf[0] !== 0x05 || buf[1] !== 0x00) {
          fail(new Error(`SOCKS5 connect rejected (${buf[1]})`));
          return;
        }
        const atyp = buf[3];
        const needed = atyp === 0x01 ? 10 : (atyp === 0x04 ? 22 : (atyp === 0x03 ? 7 + buf[4] : -1));
        if (needed < 0) { fail(new Error('SOCKS5 invalid address type')); return; }
        if (buf.length < needed) return;
        const leftover = buf.subarray(needed);
        sock.off('data', onData);
        if (leftover.length) sock.unshift(leftover);
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        sock.off('error', fail);
        resolve(sock);
      }
    };
    const onData = chunk => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      tryParse();
    };
    sock.once('connect', () => {
      sock.on('data', onData);
      sock.write(Buffer.from([0x05, 0x01, 0x00]));
    });
  });
}

async function openProxiedTlsSocket(proxy, targetHost, targetPort, connectTimeoutMs, signal) {
  const isSocks = proxy.protocol === 'socks5:' || proxy.protocol === 'socks5h:';
  const tunnel = isSocks
    ? await openSocks5Tunnel(proxy, targetHost, targetPort, connectTimeoutMs, signal)
    : await openHttpConnectTunnel(proxy, targetHost, targetPort, connectTimeoutMs, signal);

  return new Promise((resolve, reject) => {
    let settled = false;
    const tlsSock = tls.connect({
      socket: tunnel,
      ...(net.isIP(targetHost) ? {} : { servername: targetHost })
    });
    const fail = err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try { tlsSock.destroy(); } catch {}
      reject(err);
    };
    const onAbort = () => fail(signal?.reason || new Error('TLS handshake aborted'));
    const timer = setTimeout(() => fail(new Error('TLS handshake timeout')), connectTimeoutMs);
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    tlsSock.once('error', fail);
    tlsSock.once('secureConnect', () => {
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      tlsSock.off('error', fail);
      resolve(tlsSock);
    });
  });
}

function wrapIncomingMessage(res, finalUrl, redirected) {
  const headersMap = new Map();
  for (const [k, v] of Object.entries(res.headers || {})) {
    if (v !== undefined) headersMap.set(k.toLowerCase(), Array.isArray(v) ? v.join(', ') : String(v));
  }
  let consumed = false;
  const readAllBytes = async () => {
    if (consumed) return Buffer.alloc(0);
    consumed = true;
    const chunks = [];
    for await (const chunk of res) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  };
  const status = Number(res.statusCode || 0);
  return {
    ok: status >= 200 && status < 300,
    status,
    redirected,
    url: finalUrl,
    headers: {
      get(name) {
        return headersMap.get(String(name || '').toLowerCase()) ?? null;
      }
    },
    body: Object.assign(Readable.toWeb ? res : res, {
      cancel: () => {
        try { res. resume(); res.destroy(); } catch {}
        return Promise.resolve();
      }
    }),
    async text() {
      return (await readAllBytes()).toString('utf8');
    },
    async json() {
      return JSON.parse(await this.text());
    }
  };
}

export async function httpsFetchViaProxy(targetUrl, proxy, options = {}) {
  const redirectMode = options.redirect || 'follow';
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 45000;
  const connectTimeoutMs = Math.min(timeoutMs, 10000);
  const signal = options.signal;
  let currentUrl = String(targetUrl);
  let method = String(options.method || 'GET').toUpperCase();
  const baseHeaders = { ...(options.headers || {}) };
  let redirected = false;

  for (let hop = 0; hop <= 6; hop++) {
    signal?.throwIfAborted?.();
    const parsed = new URL(currentUrl);
    if (parsed.protocol !== 'https:') throw new Error('Only HTTPS URLs are supported through update proxy');
    const targetHost = parsed.hostname.replace(/^\[|\]$/g, '');
    const targetPort = parsed.port ? Number(parsed.port) : 443;

    const tlsSock = await openProxiedTlsSocket(proxy, targetHost, targetPort, connectTimeoutMs, signal);
    const agent = new https.Agent({ keepAlive: false });
    agent.createConnection = () => tlsSock;

    const res = await new Promise((resolve, reject) => {
      let settled = false;
      const reqHeaders = { ...baseHeaders, Host: parsed.host, Connection: 'close' };
      if (!Object.keys(reqHeaders).some(k => k.toLowerCase() === 'user-agent')) {
        reqHeaders['User-Agent'] = 'agy-persistent';
      }
      const req = https.request({
        hostname: targetHost,
        port: targetPort,
        path: parsed.pathname + parsed.search,
        method,
        headers: reqHeaders,
        agent
      });
      const onAbort = () => {
        const err = signal?.reason || new Error('Request aborted');
        try { req.destroy(err); } catch {}
        try { tlsSock.destroy(); } catch {}
        if (!settled) { settled = true; reject(err); }
      };
      if (signal) {
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      req.setTimeout(timeoutMs, () => req.destroy(new Error('Proxy request timeout')));
      req.once('error', err => {
        signal?.removeEventListener('abort', onAbort);
        try { tlsSock.destroy(); } catch {}
        if (!settled) { settled = true; reject(err); }
      });
      req.once('response', response => {
        signal?.removeEventListener('abort', onAbort);
        if (!settled) { settled = true; resolve(response); }
      });
      req.end();
    });

    const code = Number(res.statusCode || 0);
    if ([301, 302, 303, 307, 308].includes(code) && redirectMode !== 'manual') {
      const loc = res.headers?.location;
      res.resume();
      try { tlsSock.destroy(); } catch {}
      if (redirectMode === 'error') {
        throw new Error('Unexpected redirect');
      }
      if (!loc) throw new Error('Redirect missing Location header');
      currentUrl = new URL(loc, currentUrl).toString();
      if (code === 303 && method !== 'HEAD') method = 'GET';
      redirected = true;
      continue;
    }

    return wrapIncomingMessage(res, currentUrl, redirected);
  }
  throw new Error('Too many redirects');
}

export function createProxyAwareFetcher({ env = process.env, fallback = fetch, getProxies = () => getCachedProxyCandidates(env) } = {}) {
  return async (url, options = {}) => {
    const urlStr = String(url || '');
    if (!/^https:\/\//i.test(urlStr)) return fallback(url, options);
    options.signal?.throwIfAborted?.();

    const candidates = await getProxies();
    for (const candidate of candidates) {
      try {
        return await httpsFetchViaProxy(urlStr, candidate, options);
      } catch {
        if (options.signal?.aborted) break;
      }
    }
    options.signal?.throwIfAborted?.();
    return fallback(url, options);
  };
}
