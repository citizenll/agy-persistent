import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, watch } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { devToolsPortFile, pluginDataDir } from './paths.mjs';
import { resolveEffectiveLanguage } from './settings.mjs';
import {
  migrateLegacyPowertoolsSessions,
  readLatestUserTurnStartMs,
  readPersistentSessions,
  setPersistentSession,
  updatePersistentTurnState
} from './persistent-mode.mjs';
import {
  deletePredictionCacheEntry,
  readPredictionCache,
  readPredictionContext,
  savePredictionCacheEntry
} from './prompt-prediction.mjs';
import { updateInstalledComponentSettings } from './lifecycle.mjs';
import { createWslCdpBridge, isWindowsHostedWsl } from './wsl.mjs';

const BINDING_NAME = '__agyPersistentHost';
const CLIENT_SCRIPT_PATH = join(dirname(fileURLToPath(import.meta.url)), 'client-ui.js');
const DEFAULT_PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const VALID_IDENT_RE = /^[A-Za-z_$][\w$]*$/;

const HUB_TITLE_RE = /(?:(?:^| - |\(\d+\) )Antigravity(?:\s*(?:\([^)]+\)|\[[^\]]+\]))?|(?:\s|^)(?:\((?:SSH|WSL):\s*[^)]+\)|\[(?:SSH|WSL):\s*[^\]]+\]))$/;
const HUB_PATH_RE = /^\/(?:c\/[a-zA-Z0-9][a-zA-Z0-9_~-]{0,127}|powertools|customizations|automations)(?:\/|$)/;

const ANCHOR_EXPRESSION = `(() => {
  if (typeof globalThis.createFileRoute === 'function') return globalThis.createFileRoute;
  if (typeof globalThis.createLazyFileRoute === 'function') return globalThis.createLazyFileRoute;
  const router = globalThis.__TSR_ROUTER__;
  if (typeof router?.options?.routeTree?.options?.component === 'function') return router.options.routeTree.options.component;
  const root = typeof document !== 'undefined' ? document.getElementById('root') : null;
  if (root) {
    const key = Object.keys(root).find(k => k.startsWith('__reactContainer$') || k.startsWith('__reactFiber$'));
    let node = key ? root[key]?.current || root[key] : null;
    for (let i = 0; i < 64 && node; i += 1) {
      if (typeof node.elementType === 'function') return node.elementType;
      node = node.child || node.sibling;
    }
  }
  return null;
})()`;

export function isLoopbackHubUrl(url) {
  return !url.username && !url.password &&
    ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
    (url.protocol === 'https:' || (url.protocol === 'http:' && Number(url.port) > 0));
}

export function isHubTarget(target) {
  if (!target || target.type !== 'page' || !target.webSocketDebuggerUrl) return false;
  try {
    const url = new URL(target.url || '');
    if (url.protocol === 'vscode-file:' || url.pathname.includes('workbench')) return false;
    if (!isLoopbackHubUrl(url)) return false;
    if (HUB_PATH_RE.test(url.pathname)) return true;
    if (url.pathname === '/' || url.pathname === '/index.html') {
      return !target.title || HUB_TITLE_RE.test(String(target.title).trim()) || /Antigravity/i.test(String(target.title));
    }
    return false;
  } catch {
    return false;
  }
}

export function readClientSource() {
  return readFileSync(CLIENT_SCRIPT_PATH, 'utf8');
}

export function clientBundleHash(source = readClientSource()) {
  return createHash('sha256').update(source).digest('hex').slice(0, 16);
}

/**
 * Zero-Debugger.enable extraction of @bufbuild/protobuf { I, Wb } from Closure-Compiler [[Scopes]].
 * Never pauses V8 and never calls Debugger.enable, so it cannot collide with Powertools or DevTools.
 */
export async function ensureProtoHelpersViaScopes(client) {
  const checkExpr = `Boolean(
    (globalThis.__agyPersistentProto?.I && typeof globalThis.__agyPersistentProto?.Wb === 'function') ||
    (globalThis.__agyNativeBindings?.bindings?.I && typeof globalThis.__agyNativeBindings?.bindings?.Wb === 'function')
  )`;
  const existing = await client.send('Runtime.evaluate', { expression: checkExpr, returnByValue: true, silent: true }).catch(() => null);
  if (existing?.result?.value === true) return { ok: true, mode: 'cached' };

  const objectGroup = `__agy_persistent_proto_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  try {
    const anchor = await client.send('Runtime.evaluate', {
      expression: ANCHOR_EXPRESSION,
      returnByValue: false,
      silent: true,
      objectGroup
    });
    const anchorId = anchor?.result?.objectId;
    if (!anchorId) return { ok: false, reason: 'anchor_missing' };

    const anchorProps = await client.send('Runtime.getProperties', {
      objectId: anchorId,
      ownProperties: false,
      generatePreview: false
    });
    const scopesId = anchorProps?.internalProperties?.find(p => p.name === '[[Scopes]]')?.value?.objectId;
    if (!scopesId) return { ok: false, reason: 'scopes_missing' };

    const scopesList = await client.send('Runtime.getProperties', {
      objectId: scopesId,
      ownProperties: true,
      generatePreview: false
    });
    const closureScopes = (scopesList?.result || []).filter(entry =>
      entry?.value?.objectId &&
      (entry.value.subtype === 'internal#scope' || entry.value.type === 'object') &&
      typeof entry.value.description === 'string' &&
      entry.value.description.startsWith('Closure')
    );
    if (!closureScopes.length) return { ok: false, reason: 'closure_scope_missing' };

    const extracted = await client.send('Runtime.callFunctionOn', {
      objectId: anchorId,
      functionDeclaration: `function(...scopes) {
        let foundSchema = null;
        let foundCreate = null;
        for (const scope of scopes) {
          const bag = scope?.object;
          if (!bag) continue;
          for (const name of Object.keys(bag)) {
            if (name.startsWith('__agy') || !${VALID_IDENT_RE}.test(name)) continue;
            let val;
            try { val = Object.getOwnPropertyDescriptor(bag, name)?.value; } catch { continue; }
            if (!foundSchema && val && typeof val === 'object' && !Array.isArray(val)) {
              try {
                if (Object.getOwnPropertyDescriptor(val, 'CascadeConfigSchema')?.value) foundSchema = val;
              } catch {}
            } else if (!foundCreate && typeof val === 'function') {
              try {
                const src = Function.prototype.toString.call(val);
                if (src.includes('.$typeName=') && src.includes('.members') && src.includes('oneof') && src.includes('Object.create')) {
                  foundCreate = val;
                }
              } catch {}
            }
            if (foundSchema && foundCreate) break;
          }
          if (foundSchema && foundCreate) break;
        }
        if (foundSchema && foundCreate) {
          globalThis.__agyPersistentProto = { I: foundSchema, Wb: foundCreate };
          return true;
        }
        return false;
      }`,
      arguments: closureScopes.map(s => ({ objectId: s.value.objectId })),
      returnByValue: true,
      silent: true
    });
    return { ok: extracted?.result?.value === true, mode: 'scopes' };
  } catch {
    return { ok: false, reason: 'exception' };
  } finally {
    await client.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => {});
  }
}

function createCdpConnection(wsUrl, { onBindingCalled, onDisconnect }) {
  const ws = new WebSocket(wsUrl);
  let nextId = 1;
  let closed = false;
  const pending = new Map();

  function rejectAll(err) {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    pending.clear();
  }

  const openPromise = new Promise((resolveOpen, rejectOpen) => {
    const timer = setTimeout(() => {
      rejectOpen(new Error('CDP WebSocket connect timeout'));
      try { ws.close(); } catch {}
    }, 6000);
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolveOpen();
    }, { once: true });
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      rejectOpen(new Error('CDP WebSocket error'));
    }, { once: true });
  });

  ws.addEventListener('message', event => {
    let msg;
    try { msg = JSON.parse(String(event.data)); } catch { return; }
    if (msg && Number.isInteger(msg.id) && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(new Error(msg.error.message || 'CDP command error'));
      else entry.resolve(msg.result);
      return;
    }
    if (msg?.method === 'Runtime.bindingCalled' && msg.params?.name === BINDING_NAME) {
      onBindingCalled?.(msg.params.payload, msg.params.executionContextId);
    }
  });

  const handleClose = () => {
    if (closed) return;
    closed = true;
    rejectAll(new Error('CDP WebSocket closed'));
    onDisconnect?.();
  };
  ws.addEventListener('close', handleClose, { once: true });
  ws.addEventListener('error', handleClose, { once: true });

  return {
    ready: openPromise,
    get isOpen() {
      return !closed && ws.readyState === WebSocket.OPEN;
    },
    send(method, params = {}, timeoutMs = 8000) {
      if (closed || ws.readyState !== WebSocket.OPEN) {
        return Promise.reject(new Error('CDP WebSocket not open'));
      }
      const id = nextId++;
      return new Promise((resolveCmd, rejectCmd) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectCmd(new Error(`CDP timeout: ${method}`));
        }, timeoutMs);
        pending.set(id, { resolve: resolveCmd, reject: rejectCmd, timer });
        try {
          ws.send(JSON.stringify({ id, method, params }));
        } catch (err) {
          clearTimeout(timer);
          pending.delete(id);
          rejectCmd(err);
        }
      });
    },
    close() {
      closed = true;
      rejectAll(new Error('CDP connection closed'));
      try { ws.close(); } catch {}
    }
  };
}

export function startPersistentHost({
  version,
  home = homedir(),
  pluginDir = DEFAULT_PLUGIN_DIR,
  dataDir = pluginDataDir({ home }),
  portFile,
  settings,
  updateChecks,
  onCheckUpdate,
  onInstallUpdate,
  onUpdateStatus,
  onDebugPortReady,
  onMissingDebugPort,
  pollIntervalMs = 2500
}) {
  const connections = new Map();
  const inWsl = isWindowsHostedWsl();
  const wslBridge = inWsl ? createWslCdpBridge() : null;
  let stopped = false;
  let lastConnected = false;
  let syncingHooks = Promise.resolve();
  let sessionsWatcher = null;

  function syncHooksOnDisk() {
    syncingHooks = syncingHooks
      .then(() => updateInstalledComponentSettings({ home, pluginDir, dataDir }, settings, () => settings.get()))
      .catch(() => {});
    return syncingHooks;
  }

  function buildPushSnapshot() {
    const curSettings = settings.get();
    return {
      version,
      settings: curSettings,
      effectiveLanguage: resolveEffectiveLanguage(curSettings.language),
      sessions: readPersistentSessions(dataDir),
      predictions: readPredictionCache(dataDir),
      updateCheck: updateChecks?.peek?.(version) || null
    };
  }

  async function broadcastState(extra = {}) {
    const payload = { ...buildPushSnapshot(), ...extra };
    const expr = `globalThis.__agyPersistent?.onHostPush?.(${JSON.stringify(payload)})`;
    await Promise.all([...connections.values()].map(entry =>
      entry.conn.isOpen
        ? entry.conn.send('Runtime.evaluate', { expression: expr, silent: true }).catch(() => {})
        : Promise.resolve()
    ));
  }

  async function handleRpcRequest(conn, rawPayload) {
    let req;
    try { req = JSON.parse(String(rawPayload || '{}')); } catch { return; }
    const id = req?.id;
    const method = String(req?.method || '');
    const params = req?.params && typeof req.params === 'object' ? req.params : {};
    if (!id || !method) return;

    const reply = (ok, value) => {
      if (!conn.isOpen) return;
      const expr = `globalThis.__agyPersistentDeliver?.(${JSON.stringify(id)}, ${ok ? 'true' : 'false'}, ${JSON.stringify(value)})`;
      void conn.send('Runtime.evaluate', { expression: expr, silent: true }).catch(() => {});
    };

    try {
      if (method === 'init') {
        const curSettings = settings.get();
        const hostLang = typeof params.navigatorLanguage === 'string' ? params.navigatorLanguage : '';
        const upStatus = typeof onUpdateStatus === 'function' ? await onUpdateStatus().catch(() => ({ status: 'idle' })) : { status: 'idle' };
        reply(true, {
          version,
          settings: curSettings,
          effectiveLanguage: resolveEffectiveLanguage(curSettings.language, hostLang),
          sessions: readPersistentSessions(dataDir),
          predictions: readPredictionCache(dataDir),
          updateCheck: updateChecks?.peek?.(version) || null,
          updateState: upStatus
        });
        return;
      }
      if (method === 'persistent.list') {
        reply(true, { ok: true, sessions: readPersistentSessions(dataDir) });
        return;
      }
      if (method === 'persistent.set') {
        let turnStart = Number(params.activeTurnStartedAt) || 0;
        if (params.enabled === true && !(turnStart > 0) && params.isRunning === true) {
          turnStart = readLatestUserTurnStartMs(params.conversationId, { home }) || Date.now();
        }
        const res = setPersistentSession(dataDir, params.conversationId, params.enabled === true, {
          ...(turnStart > 0 ? { activeTurnStartedAt: turnStart } : {})
        });
        await syncHooksOnDisk();
        reply(true, res);
        void broadcastState();
        return;
      }
      if (method === 'persistent.markTurnStart') {
        const ts = Number(params.activeTurnStartedAt) > 0 ? Number(params.activeTurnStartedAt) : Date.now();
        const session = updatePersistentTurnState(dataDir, params.conversationId, { activeTurnStartedAt: ts });
        reply(true, { ok: true, conversationId: params.conversationId, activeTurnStartedAt: session?.activeTurnStartedAt || ts, session });
        return;
      }
      if (method === 'persistent.turnInfo') {
        const sessions = readPersistentSessions(dataDir);
        const existing = sessions[params.conversationId];
        const fromTranscript = readLatestUserTurnStartMs(params.conversationId, { home });
        const resolvedTs = fromTranscript > 0
          ? fromTranscript
          : (existing?.activeTurnStartedAt > 0 ? existing.activeTurnStartedAt : 0);
        if (existing?.enabled && resolvedTs > 0 && existing.activeTurnStartedAt !== resolvedTs) {
          updatePersistentTurnState(dataDir, params.conversationId, { activeTurnStartedAt: resolvedTs });
        }
        reply(true, {
          ok: true,
          conversationId: params.conversationId,
          activeTurnStartedAt: resolvedTs
        });
        return;
      }
      if (method === 'prediction.context') {
        const curSettings = settings.get();
        const hostLang = typeof params.uiLanguage === 'string' ? params.uiLanguage : '';
        const uiLang = resolveEffectiveLanguage(curSettings.language, hostLang);
        reply(true, readPredictionContext(params.conversationId, { home, uiLanguage: uiLang }));
        return;
      }
      if (method === 'prediction.save') {
        const saved = savePredictionCacheEntry(dataDir, params.conversationId, params.entry);
        reply(true, { ok: Boolean(saved), entry: saved });
        return;
      }
      if (method === 'prediction.clear') {
        const cleared = deletePredictionCacheEntry(dataDir, params.conversationId);
        reply(true, { ok: true, cleared });
        return;
      }
      if (method === 'settings.set') {
        await updateInstalledComponentSettings({ home, pluginDir, dataDir }, settings, () => settings.set(params.patch || {}));
        const curSettings = settings.get();
        updateChecks?.setChannel?.(curSettings.updateChannel);
        reply(true, { ok: true, settings: curSettings });
        void broadcastState();
        return;
      }
      if (method === 'updates.check') {
        const checkRes = typeof onCheckUpdate === 'function'
          ? await onCheckUpdate({ force: params.force !== false })
          : null;
        const upStatus = typeof onUpdateStatus === 'function' ? await onUpdateStatus().catch(() => ({ status: 'idle' })) : { status: 'idle' };
        reply(true, { ok: true, updateCheck: checkRes, updateState: upStatus });
        void broadcastState({ updateCheck: checkRes, updateState: upStatus });
        return;
      }
      if (method === 'updates.install') {
        if (typeof onInstallUpdate !== 'function') throw new Error('当前环境不支持热更新');
        const startRes = await onInstallUpdate({ version: params.version });
        const upStatus = typeof onUpdateStatus === 'function' ? await onUpdateStatus().catch(() => startRes) : startRes;
        reply(true, { ok: true, result: startRes, updateState: upStatus });
        void broadcastState({ updateState: upStatus });
        return;
      }
      if (method === 'updates.status') {
        const upStatus = typeof onUpdateStatus === 'function' ? await onUpdateStatus().catch(() => ({ status: 'idle' })) : { status: 'idle' };
        reply(true, {
          ok: true,
          currentVersion: version,
          updateCheck: updateChecks?.peek?.(version) || null,
          updateState: upStatus
        });
        return;
      }
      reply(false, { error: `Unknown RPC method: ${method}` });
    } catch (err) {
      reply(false, { error: err?.message || String(err) });
    }
  }

  async function injectIntoConnection(conn) {
    const source = readClientSource();
    const hash = clientBundleHash(source);
    await conn.send('Runtime.enable');
    await conn.send('Runtime.addBinding', { name: BINDING_NAME });
    await ensureProtoHelpersViaScopes(conn);
    const bootstrap = `globalThis.__agyPersistentVersion=${JSON.stringify(version)};globalThis.__agyPersistentBundleHash=${JSON.stringify(hash)};\n${source}`;
    await conn.send('Runtime.evaluate', {
      expression: bootstrap,
      silent: false,
      returnByValue: true
    });
  }

  async function attachTarget(target) {
    const id = String(target.id || target.webSocketDebuggerUrl);
    if (connections.has(id)) {
      const existing = connections.get(id);
      if (existing.conn.isOpen) {
        const probe = await existing.conn.send('Runtime.evaluate', {
          expression: 'Boolean(globalThis.__agyPersistent?.healthy)',
          returnByValue: true,
          silent: true
        }).catch(() => null);
        if (probe?.result?.value === true) return;
        try { await injectIntoConnection(existing.conn); } catch { existing.conn.close(); connections.delete(id); }
        return;
      }
      connections.delete(id);
    }

    const conn = createCdpConnection(target.webSocketDebuggerUrl, {
      onBindingCalled: payload => { void handleRpcRequest(conn, payload); },
      onDisconnect: () => {
        if (connections.get(id)?.conn === conn) connections.delete(id);
      }
    });
    connections.set(id, { id, conn, url: target.url || '' });
    try {
      await conn.ready;
      if (stopped) { conn.close(); connections.delete(id); return; }
      await injectIntoConnection(conn);
    } catch {
      conn.close();
      if (connections.get(id)?.conn === conn) connections.delete(id);
    }
  }

  async function pollTargets() {
    if (stopped) return;
    const resolvedPortFile = devToolsPortFile({ home, portFile });
    if (!existsSync(resolvedPortFile)) {
      onMissingDebugPort?.();
      return;
    }
    let rawPort = 0;
    try {
      const firstLine = readFileSync(resolvedPortFile, 'utf8').split(/\r?\n/, 1)[0].trim();
      if (/^\d{1,5}$/.test(firstLine)) rawPort = Number(firstLine);
    } catch {}
    if (rawPort < 1 || rawPort > 65535) {
      onMissingDebugPort?.();
      return;
    }

    try {
      let host = '127.0.0.1';
      let port = rawPort;
      if (wslBridge) {
        const ep = await wslBridge.endpointFor(rawPort);
        host = ep.host;
        port = ep.port;
      }
      const res = await fetch(`http://${host}:${port}/json/list`, {
        redirect: 'error',
        signal: AbortSignal.timeout(3000)
      });
      if (!res.ok) {
        await res.body?.cancel?.();
        return;
      }
      let list = await res.json();
      if (wslBridge) list = wslBridge.rewriteTargets(list, rawPort);
      if (!lastConnected) {
        lastConnected = true;
        onDebugPortReady?.();
      }
      const hubTargets = (Array.isArray(list) ? list : []).filter(isHubTarget);
      await Promise.all(hubTargets.map(t => attachTarget(t)));
    } catch {
      // Antigravity may be restarting or closing; retry on next poll.
    }
  }

  // Watch persistent-sessions.json directory so Stop-hook updates (e.g. turn completion clearing activeTurnStartedAt)
  // push live to open renderers immediately.
  try {
    mkdirSync(dataDir, { recursive: true });
    migrateLegacyPowertoolsSessions(dataDir);
    let debounceTimer = null;
    sessionsWatcher = watch(dataDir, (_, filename) => {
      if (stopped || (filename && filename !== 'persistent-sessions.json' && filename !== 'update-state.json')) return;
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        if (!stopped && connections.size > 0) void broadcastState();
      }, 120);
      debounceTimer.unref?.();
    });
    sessionsWatcher.unref?.();
  } catch {}

  void syncHooksOnDisk();
  void pollTargets();
  const timer = setInterval(() => { void pollTargets(); }, pollIntervalMs);
  timer.unref?.();

  async function stop() {
    stopped = true;
    clearInterval(timer);
    try { sessionsWatcher?.close?.(); } catch {}
    await Promise.all([...connections.values()].map(async ({ conn }) => {
      if (conn.isOpen) {
        await conn.send('Runtime.evaluate', {
          expression: 'globalThis.__agyPersistent?.dispose?.()',
          silent: true
        }, 1500).catch(() => {});
      }
      conn.close();
    }));
    connections.clear();
    if (wslBridge) await wslBridge.close().catch(() => {});
  }

  stop.health = async () => ({
    healthy: true,
    connected: connections.size > 0,
    attachedTargets: connections.size
  });

  stop.broadcast = broadcastState;
  return stop;
}
