(() => {
  const version = typeof globalThis.__agyPersistentVersion === 'string' ? globalThis.__agyPersistentVersion : '1.0.0';
  const bundleHash = typeof globalThis.__agyPersistentBundleHash === 'string' ? globalThis.__agyPersistentBundleHash : '';

  if (
    globalThis.__agyPersistent &&
    globalThis.__agyPersistent.healthy === true &&
    globalThis.__agyPersistent.version === version &&
    (!bundleHash || globalThis.__agyPersistent.bundleHash === bundleHash)
  ) {
    globalThis.__agyPersistent.sync?.();
    return;
  }
  try { globalThis.__agyPersistent?.dispose?.(); } catch {}

  let disposed = false;
  let rpcSeq = 1;
  const pendingRpc = new Map();

  const PERSISTENT_BUDGET_MS = 24 * 60 * 60 * 1000;
  const PERSISTENT_REFRESH_MS = 12 * 60 * 60 * 1000;
  const WORKING_SETTLE_GRACE_MS = 650;
  const OPTIMISTIC_SEND_WINDOW_MS = 2500;
  const SAFE_CONVERSATION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_~-]{0,127}$/;

  let settings = {
    enabled: true,
    directSend: true,
    promptPrediction: true,
    showElapsedPill: true,
    autoCheckUpdates: true,
    autoInstallUpdates: true,
    updateChannel: 'stable',
    language: 'auto'
  };
  let effectiveLanguage = detectBrowserLanguage();
  const persistentSessions = new Map();
  let draftPersistentMode = false;
  const localTurnStartedAt = new Map();
  const localSendMarkAt = new Map();
  const turnInfoFetchedFor = new Set();
  const lastRawWorkingAt = new Map();
  const optimisticSendUntil = new Map();
  const canceledUntil = new Map();
  let updateCheck = null;
  let updateState = { status: 'idle' };
  let updatePollTimer = null;
  let popoverAnchorBtn = null;
  let popoverEl = null;
  let pluginPageCardEl = null;
  let pluginPageCardSig = '';
  let tooltipEl = null;
  let tooltipTarget = null;
  let lastRouteCid = '';

  const switchMountsByCard = new WeakMap();
  const elapsedMountsByCard = new WeakMap();
  const predictionMountsByCard = new WeakMap();
  const composingEditables = new WeakSet();
  const activeCards = new Set();
  const internalUtilityCascadeIds = new Set();
  const predictionByCid = new Map();
  const predictionTransientFailUntil = new Map();
  const activePredictionJobs = new Map();
  const pendingPredictionTimers = new Map();
  let resolvedHeliumModelId = 0;
  let resolvingHeliumModelPromise = null;
  let initHydrated = typeof globalThis.__agyPersistentHost !== 'function';
  let storeUnsubscribe = null;
  let subscribedStoreRef = null;
  let cachedFiberKey = '';

  function detectBrowserLanguage() {
    const raw = String(globalThis.navigator?.language || 'zh-CN').trim();
    if (/^zh[-_](?:tw|hk|mo|hant)/i.test(raw)) return 'zh-TW';
    if (/^zh/i.test(raw)) return 'zh-CN';
    return 'en';
  }

  function resolveUiLang() {
    if (settings.language && settings.language !== 'auto') return settings.language;
    return effectiveLanguage || detectBrowserLanguage();
  }

  function tr(zhCn, en, zhTw) {
    const lang = resolveUiLang();
    if (/^en/i.test(lang)) return en;
    if (/^zh[-_](?:tw|hk|mo|hant)/i.test(lang)) return zhTw || zhCn;
    return zhCn;
  }

  function formatElapsed(elapsedMs, langOverride) {
    const totalSec = Math.max(0, Math.floor((Number(elapsedMs) || 0) / 1000));
    const hours = Math.floor(totalSec / 3600);
    const minutes = Math.floor((totalSec % 3600) / 60);
    const seconds = totalSec % 60;
    const lang = String(langOverride || resolveUiLang() || 'zh-CN');
    if (/^en/i.test(lang)) {
      if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
      if (minutes > 0) return `${minutes}m ${seconds}s`;
      return `${seconds}s`;
    }
    if (/^zh[-_](?:tw|hk|mo|hant)/i.test(lang)) {
      if (hours > 0) return `${hours}小時 ${minutes}分鐘 ${seconds}秒`;
      if (minutes > 0) return `${minutes}分鐘 ${seconds}秒`;
      return `${seconds}秒`;
    }
    if (hours > 0) return `${hours}小时 ${minutes}分钟 ${seconds}秒`;
    if (minutes > 0) return `${minutes}分钟 ${seconds}秒`;
    return `${seconds}秒`;
  }

  // Host RPC bridge via CDP Runtime.addBinding('__agyPersistentHost')
  globalThis.__agyPersistentDeliver = function (id, ok, payload) {
    const entry = pendingRpc.get(id);
    if (!entry) return;
    pendingRpc.delete(id);
    clearTimeout(entry.timer);
    if (ok) entry.resolve(payload);
    else entry.reject(new Error(payload?.error || 'RPC failed'));
  };

  function rpc(method, params = {}, timeoutMs = 12000) {
    if (disposed || typeof globalThis.__agyPersistentHost !== 'function') {
      return Promise.resolve(null);
    }
    const id = `p_${rpcSeq++}_${Date.now()}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRpc.delete(id);
        reject(new Error(`RPC timeout: ${method}`));
      }, timeoutMs);
      pendingRpc.set(id, { resolve, reject, timer });
      try {
        globalThis.__agyPersistentHost(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        pendingRpc.delete(id);
        reject(err);
      }
    });
  }

  function cleanConversationId(raw) {
    if (typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    return SAFE_CONVERSATION_ID_RE.test(trimmed) ? trimmed : '';
  }

  function extractConversationIdFromPath(pathname) {
    if (typeof pathname !== 'string' || !pathname) return '';
    const match = pathname.match(/^\/c\/([^/?#+]+)(?:[/?#+]|$)/);
    if (!match) return '';
    try {
      const decoded = decodeURIComponent(match[1]);
      return cleanConversationId(decoded);
    } catch {
      return '';
    }
  }

  function currentRouteConversationId() {
    return extractConversationIdFromPath(globalThis.location?.pathname || '');
  }

  function fiberOf(el) {
    if (!el || typeof el !== 'object') return undefined;
    if (cachedFiberKey && Object.hasOwn(el, cachedFiberKey)) return el[cachedFiberKey];
    const key = Object.keys(el).find(k => k.startsWith('__reactFiber$'));
    if (key) cachedFiberKey = key;
    return key ? el[key] : undefined;
  }

  function providersOf(el) {
    const out = [];
    for (let node = fiberOf(el); node; node = node.return) {
      if (node.tag === 10 && node.memoizedProps?.value !== undefined) {
        out.push(node.memoizedProps.value);
      }
    }
    return out;
  }

  function pageSourceEl() {
    if (typeof document === 'undefined') return null;
    const candidates = [
      ...activeCards,
      document.querySelector('[data-testid="model-selector-trigger"]'),
      document.querySelector('[aria-label="Message input"],[data-agy-original-aria-label="Message input"]'),
      document.querySelector('.surface-composer-card'),
      document.querySelector('[data-testid="agent-input-box"]'),
      document.querySelector('a[href="/customizations"]'),
      document.querySelector('#root')?.firstElementChild,
      document.body?.firstElementChild
    ].filter(Boolean);
    return candidates.find(el => Boolean(fiberOf(el))) || candidates[0] || null;
  }

  function composerConversationId(modelEl, card) {
    for (const startEl of [modelEl, card]) {
      for (let node = fiberOf(startEl); node; node = node.return) {
        const p = node.memoizedProps;
        const raw =
          p?.conversationId ||
          p?.effectiveCascadeId ||
          p?.cascadeId ||
          p?.value?.cascadeId ||
          p?.value?.cascadeContext?.cascadeId ||
          p?.value?.cascadeContext?.state?.conversationId;
        const cid = cleanConversationId(raw);
        if (cid) return cid;
      }
    }
    const domId = cleanConversationId(
      card?.getAttribute?.('data-cascade-id') ||
      card?.closest?.('[data-cascade-id]')?.getAttribute?.('data-cascade-id') ||
      ''
    );
    if (domId) return domId;
    return currentRouteConversationId();
  }

  function findAllConversationServices(sourceEl) {
    const out = [];
    const pushSvc = candidate => {
      if (
        candidate &&
        typeof candidate.sendUserCascadeMessage === 'function' &&
        typeof candidate.forkConversation === 'function' &&
        !out.includes(candidate)
      ) {
        out.push(candidate);
      }
    };
    const targets = [sourceEl, pageSourceEl(), ...activeCards].filter(Boolean);
    for (const el of targets) {
      for (const v of providersOf(el)) pushSvc(v);
    }
    try {
      const fromPt = globalThis.__agyNativeAdapter?.service?.(sourceEl);
      if (fromPt && typeof fromPt.sendUserCascadeMessage === 'function' && !out.includes(fromPt)) {
        out.push(fromPt);
      }
    } catch {}
    return out;
  }

  function findRawUtilityService(sourceEl) {
    const all = findAllConversationServices(sourceEl);
    return (
      all.find(s => isRawAntigravityMethod(s.__agyPersistentSendHook?.underlying || s.sendUserCascadeMessage, 'u(...z)')) ||
      all.find(s => !String(s.__agyPersistentSendHook?.underlying || s.sendUserCascadeMessage || '').includes('sendWithOverrides')) ||
      all[0] ||
      null
    );
  }

  function findConversationService(sourceEl) {
    return findAllConversationServices(sourceEl)[0] || null;
  }

  function findAllOptimisticProviders(sourceEl) {
    const out = [];
    const targets = [sourceEl, pageSourceEl(), ...activeCards].filter(Boolean);
    for (const el of targets) {
      for (const v of providersOf(el)) {
        if (
          v &&
          typeof v.appendOptimisticUserMessage === 'function' &&
          typeof v.lockQueuedMessageActions === 'function' &&
          !out.includes(v)
        ) {
          out.push(v);
        }
      }
    }
    return out;
  }

  function findReduxStore(sourceEl) {
    const targets = [sourceEl, pageSourceEl(), ...activeCards].filter(Boolean);
    for (const el of targets) {
      const found = providersOf(el)
        .map(v => v?.store)
        .find(s => typeof s?.getState === 'function' && typeof s?.subscribe === 'function');
      if (found) return found;
    }
    if (subscribedStoreRef && typeof subscribedStoreRef.getState === 'function') return subscribedStoreRef;
    try { return globalThis.__agyNativeAdapter?.store?.() || null; } catch { return null; }
  }

  function ensureStoreSubscription() {
    const store = findReduxStore();
    if (!store || store === subscribedStoreRef) return;
    try { storeUnsubscribe?.(); } catch {}
    subscribedStoreRef = store;
    try {
      storeUnsubscribe = store.subscribe(() => {
        if (!disposed) scheduleSync();
      });
    } catch {
      storeUnsubscribe = null;
    }
  }

  function protoNumber(val, fallback = 0) {
    if (typeof val === 'bigint') return Number(val);
    const n = Number(val);
    return Number.isFinite(n) ? n : fallback;
  }

  function protoTimestampMs(ts) {
    if (!ts || typeof ts !== 'object') return 0;
    const sec = protoNumber(ts.seconds, NaN);
    const nanos = protoNumber(ts.nanos, 0);
    if (!Number.isFinite(sec) || sec <= 0) return 0;
    return Math.round(sec * 1000 + nanos / 1e6);
  }

  function isAutoCommitTrajectory(entry) {
    return entry?.trajectoryType === 23 || entry?.trajectoryMetadata?.trajectoryType === 23 || entry?.metadata?.trajectoryType === 23;
  }

  function isSideQuestionEntry(entry) {
    if (!entry) return false;
    const meta = entry.trajectoryMetadata || {};
    return entry.trajectoryType === 22 || meta.trajectoryType === 22 || Boolean(entry.isSideQuestion || meta.isSideQuestion);
  }

  const MESSAGE_DELIVERY_NEXT_INVOCATION = 1;
  const MESSAGE_DELIVERY_WHEN_IDLE = 2;

  function isHardIdleTerminalReason(reason) {
    if (typeof reason === 'number') return [1, 2, 6, 8, 9, 11, 12].includes(reason);
    if (typeof reason === 'string') {
      const upper = reason.trim().toUpperCase();
      return [
        'ERROR',
        'USER_CANCELED',
        'MAX_FORCED_INVOCATIONS',
        'TERMINAL_STEP_TYPE',
        'TERMINAL_CUSTOM_HOOK',
        'MAX_TOKEN_BUDGET_EXCEEDED',
        'CHAINED'
      ].includes(upper);
    }
    return false;
  }

  function isUserCanceledReason(reason) {
    return reason === 2 || String(reason || '').trim().toUpperCase() === 'USER_CANCELED';
  }

  function hasNonDaemonBackgroundTasks(liveState) {
    if (!liveState || !Array.isArray(liveState.backgroundTasks)) return null;
    return liveState.backgroundTasks.some(b => b?.taskSnapshot !== undefined && !b.taskSnapshot.isDaemon);
  }

  function readLiveAgentState(cid, card) {
    if (!cid) return null;
    const candidates = [
      card,
      ...activeCards,
      ...(typeof document !== 'undefined'
        ? document.querySelectorAll('[data-testid="model-selector-trigger"],[aria-label="Message input"],[data-agy-original-aria-label="Message input"],.surface-composer-card,[data-testid="agent-input-box"]')
        : [])
    ].filter(Boolean);
    for (const el of candidates) {
      for (const val of providersOf(el)) {
        const provider = val?.cascadeContext?.state?.agentStateProvider;
        if (typeof provider?.getState === 'function') {
          try {
            const st = provider.getState();
            if (st?.conversationId === cid) return st;
          } catch {}
        }
      }
    }
    return null;
  }

  function extractLiveUserTurnStartMs(liveState) {
    if (!liveState) return 0;
    const slice = liveState.trajectorySlice;
    const steps = Array.isArray(slice?.stepsInSlice) ? slice.stepsInSlice : null;
    if (!steps || !steps.length) return 0;
    const baseIdx = Number(slice?.stepsSlice?.startIndex || 0);
    if (Array.isArray(liveState.turns) && liveState.turns.length) {
      for (let i = liveState.turns.length - 1; i >= 0; i--) {
        const idx = liveState.turns[i]?.startStepIndex;
        if (!Number.isInteger(idx)) continue;
        const step = steps[idx - baseIdx];
        if (!step) break;
        if (step?.step?.case === 'userInput' || step?.type === 14) {
          const ts = protoTimestampMs(step.metadata?.createdAt || step.metadata?.startedAt);
          if (ts > 0) return ts;
        }
      }
    }
    for (let i = steps.length - 1; i >= 0; i--) {
      const step = steps[i];
      if (step?.step?.case === 'userInput' || step?.type === 14) {
        const ts = protoTimestampMs(step.metadata?.createdAt || step.metadata?.startedAt);
        if (ts > 0) return ts;
      }
    }
    return 0;
  }

  function cardHasNativeStopButton(card) {
    if (!card || typeof card.querySelectorAll !== 'function') return false;
    const btns = card.querySelectorAll(
      'button[data-testid*="stop" i],button[data-testid*="cancel" i],button[aria-label*="Stop" i],button[aria-label*="Cancel" i],button[aria-label*="停止"]'
    );
    for (const btn of btns) {
      if (btn.closest?.('[data-agy-persistent-root],[data-agy-powertools-root]')) continue;
      if (btn.disabled || btn.hidden || btn.getAttribute?.('aria-hidden') === 'true') continue;
      return true;
    }
    return false;
  }

  function inspectConversationExecution(cid, card) {
    const now = Date.now();
    if (!cid) return { working: false, turnStartedAt: 0 };

    const store = findReduxStore(card);
    const storeState = store?.getState?.();
    const summaries = storeState?.trajectorySummaries?.summaries;
    const summary = summaries?.[cid];
    const liveState = readLiveAgentState(cid, card);

    const liveTerm = liveState?.executorMetadata?.terminationReason;
    const summaryTerm = summary?.latestExecutorTerminationReason ?? summary?.terminationReason;
    const termReason = (liveTerm != null && liveTerm !== 0) ? liveTerm : summaryTerm;

    if (isUserCanceledReason(termReason)) {
      optimisticSendUntil.delete(cid);
      lastRawWorkingAt.delete(cid);
    }

    let rawWorking = false;
    let liveTurnStartMs = extractLiveUserTurnStartMs(liveState);

    // 1. Live agentStateProvider status & active non-task steps
    if (liveState && !isAutoCommitTrajectory(liveState)) {
      const st = Number(liveState.status || 0);
      const execSt = Number(liveState.executorLoopStatus || 0);
      if (st === 2 || st === 3 || st === 4 || execSt === 2 || execSt === 3 || execSt === 4) {
        rawWorking = true;
      } else if (Array.isArray(liveState.waitingSteps) && liveState.waitingSteps.length > 0) {
        rawWorking = true;
      } else {
        const slice = liveState.trajectorySlice;
        const steps = Array.isArray(slice?.stepsInSlice) ? slice.stepsInSlice : null;
        const turnStart = liveState.turns?.at(-1)?.startStepIndex;
        const baseIdx = Number(slice?.stepsSlice?.startIndex || 0);
        if (steps && Number.isInteger(turnStart)) {
          const hasLiveStep = steps.some((s, idx) =>
            baseIdx + idx >= turnStart && !s?.taskDetails && (s?.status === 2 || s?.status === 9)
          );
          if (hasLiveStep) rawWorking = true;
        }
      }
    }

    const sessionEntry = persistentSessions.get(cid);
    const recentLocalSend = (now - (localSendMarkAt.get(cid) || 0)) < 5000;
    const nonDaemonBg = hasNonDaemonBackgroundTasks(liveState);
    const stopConfirmedIdle = Boolean(
      sessionEntry &&
      sessionEntry.activeTurnStartedAt === 0 &&
      !sessionEntry.waitingOnAsyncWakeup &&
      !recentLocalSend
    );

    // 2. Redux trajectorySummaries (including genuine awaited background tasks / subagents via notFullyIdle)
    if (!rawWorking && summary && !summary.killed && !isAutoCommitTrajectory(summary)) {
      const st = Number(summary.status || 0);
      const waiting = Array.isArray(summary.waitingSteps) && summary.waitingSteps.length > 0;
      if (st === 2 || st === 3 || st === 4 || waiting) {
        rawWorking = true;
      } else if (Boolean(summary.hasRunningSubagents || summary.hasActiveChildren)) {
        rawWorking = true;
      } else if (
        st === 1 &&
        !isHardIdleTerminalReason(termReason) &&
        Boolean(summary.notFullyIdle) &&
        nonDaemonBg !== false &&
        !stopConfirmedIdle
      ) {
        rawWorking = true;
      }
    }

    // 3. Active non-side-question child subagents in summaries
    if (!rawWorking && summaries && typeof summaries === 'object') {
      for (const [subId, entry] of Object.entries(summaries)) {
        if (!entry || subId === cid || entry.killed || isSideQuestionEntry(entry) || isAutoCommitTrajectory(entry)) continue;
        const meta = entry.trajectoryMetadata || {};
        const parent = meta.rootConversationId || entry.rootConversationId || meta.parentConversationId || entry.parentConversationId;
        if (parent !== cid) continue;
        const st = Number(entry.status || 0);
        const waiting = Array.isArray(entry.waitingSteps) && entry.waitingSteps.length > 0;
        const subTerm = entry.latestExecutorTerminationReason ?? entry.terminationReason;
        if (st === 2 || st === 3 || st === 4 || waiting || (st === 1 && !isHardIdleTerminalReason(subTerm) && Boolean(entry.notFullyIdle))) {
          rawWorking = true;
          break;
        }
      }
    }

    // 4. DOM Stop button fallback (skip when Redux summary authoritatively confirms this conversation is IDLE
    // and not in a local send window, preventing a shared SPA composer's previous-tab Stop button from tainting an idle tab)
    const summaryAuthoritativelyIdle = Boolean(
      summary &&
      Number(summary.status) === 1 &&
      !summary.notFullyIdle &&
      !summary.hasRunningSubagents &&
      !summary.hasActiveChildren &&
      !(Array.isArray(summary.waitingSteps) && summary.waitingSteps.length > 0) &&
      !recentLocalSend &&
      !(now < (optimisticSendUntil.get(cid) || 0))
    );
    if (!rawWorking && !summaryAuthoritativelyIdle && cardHasNativeStopButton(card)) {
      rawWorking = true;
    }

    const cancelBlockUntil = canceledUntil.get(cid) || 0;
    if (now < cancelBlockUntil && !rawWorking) {
      lastRawWorkingAt.delete(cid);
      optimisticSendUntil.delete(cid);
      return { working: false, turnStartedAt: 0 };
    }

    if (rawWorking) {
      lastRawWorkingAt.set(cid, now);
    }

    const inOptimisticSend = now < (optimisticSendUntil.get(cid) || 0);
    const inSettleGrace = !isUserCanceledReason(termReason) && (now - (lastRawWorkingAt.get(cid) || 0) < WORKING_SETTLE_GRACE_MS);
    const working = Boolean(rawWorking || inOptimisticSend || inSettleGrace);

    if (!working) {
      if (localTurnStartedAt.has(cid) && !(now < (optimisticSendUntil.get(cid) || 0))) {
        localTurnStartedAt.delete(cid);
        localSendMarkAt.delete(cid);
        turnInfoFetchedFor.delete(cid);
      }
      return { working: false, turnStartedAt: 0 };
    }

    const sendMark = localSendMarkAt.get(cid) || 0;
    // Ignore stale previous-turn userInput timestamps while a brand-new message is still echoing into trajectorySlice
    const freshLiveTurnStartMs = liveTurnStartMs > 0 && !(sendMark > 0 && liveTurnStartMs < sendMark - 5000)
      ? liveTurnStartMs
      : 0;
    let turnStartedAt =
      freshLiveTurnStartMs ||
      (localTurnStartedAt.get(cid) || 0) ||
      (sessionEntry?.activeTurnStartedAt > 0 && !(sendMark > 0 && sessionEntry.activeTurnStartedAt < sendMark - 5000)
        ? sessionEntry.activeTurnStartedAt
        : 0);

    if (!(turnStartedAt > 0)) {
      turnStartedAt = now;
      localTurnStartedAt.set(cid, turnStartedAt);
    } else if (freshLiveTurnStartMs > 0 && localTurnStartedAt.get(cid) !== freshLiveTurnStartMs) {
      localTurnStartedAt.set(cid, freshLiveTurnStartMs);
    }

    // Hydrate authoritative USER_INPUT timestamp from transcript.jsonl once per active turn when live slice wasn't loaded
    if (!(freshLiveTurnStartMs > 0) && !(sendMark > 0) && !turnInfoFetchedFor.has(cid)) {
      turnInfoFetchedFor.add(cid);
      void rpc('persistent.turnInfo', { conversationId: cid }).then(res => {
        const diskTs = Number(res?.activeTurnStartedAt) || 0;
        if (!disposed && diskTs > 0) {
          localTurnStartedAt.set(cid, diskTs);
          const cur = persistentSessions.get(cid);
          if (cur) persistentSessions.set(cid, { ...cur, activeTurnStartedAt: diskTs });
          scheduleSync();
        }
      }).catch(() => {});
    }

    return { working: true, turnStartedAt };
  }

  function computePersistentEntry(existing, nowMs = Date.now()) {
    const startedAt = Number.isFinite(Number(existing?.startedAt)) && Number(existing.startedAt) > 0 ? Number(existing.startedAt) : nowMs;
    let renewedAt = Number.isFinite(Number(existing?.renewedAt)) && Number(existing.renewedAt) > 0 ? Number(existing.renewedAt) : startedAt;
    if (nowMs - renewedAt >= PERSISTENT_REFRESH_MS) renewedAt = nowMs;
    const deadlineIso = typeof existing?.deadlineIso === 'string' && existing.deadlineIso.trim() && nowMs - renewedAt < PERSISTENT_REFRESH_MS
      ? existing.deadlineIso.trim()
      : new Date(renewedAt + PERSISTENT_BUDGET_MS).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const activeTurnStartedAt = Number.isFinite(Number(existing?.activeTurnStartedAt)) && Number(existing.activeTurnStartedAt) > 0
      ? Math.trunc(Number(existing.activeTurnStartedAt))
      : 0;
    const waitingOnAsyncWakeup = Boolean(existing?.waitingOnAsyncWakeup && activeTurnStartedAt > 0);
    return { enabled: true, startedAt, renewedAt, deadlineIso, activeTurnStartedAt, waitingOnAsyncWakeup };
  }

  function buildPersistentModeRule(deadlineIso) {
    const effectiveDeadline = deadlineIso || computePersistentEntry(null).deadlineIso;
    return [
      '<persistent_mode>',
      '## Overview',
      '',
      'You are now in persistent mode for this session until explicitly disabled by the user.',
      '',
      'In persistent mode, anticipate, identify, and perform useful follow-up tasks beyond immediate deliverables. Proactively look for opportunities to advance the user\'s underlying goal, even when the user has not explicitly asked you to perform each individual step.',
      '',
      'The system-provided deadline refreshes every 12 hours, allowing you to continue working beyond the current deadline for as long as the task requires. Do not rush, compromise on quality, or stop prematurely simply because the deadline is approaching.',
      '',
      'Some tasks may benefit from hours or even days of sustained work, such as babysitting experiments, monitoring deployments, optimizing performance, or iteratively refining complex simulations, games, and animations. Let the user\'s goal, success criteria, and explicit time constraints determine how long you work. Avoid unnecessary changes, unrelated tasks, or refinements that offer no meaningful improvement simply because more time is available. Respect any time limit that the user sets.',
      '',
      '## Persistence',
      '',
      'Be extremely persistent and ambitious in fulfilling the user\'s request. The user has deliberately selected this mode because they want you to work harder and longer to deliver a thorough and complete result — in this session, deep multi-round refinement and end-to-end polish explicitly override generic "minimal change / first-draft wrap-up" habits on open-ended tasks.',
      '',
      'If the user specifies a narrow, closed-form deliverable (such as fixing a specific bug or running a single command), achieve and verify that exact outcome cleanly without unrelated bloat. When the user\'s goal leaves room for judgment or craft (such as building a game, interactive UI, web/mobile app, visual design, animation, or simulation), be ambitious: treat your first working build as Round 0, never as completion. Actively seek out weaknesses, challenge your own first-pass shortcuts, and execute multiple substantive upgrade iterations. Be willing to fundamentally rework placeholder visuals, shallow mechanics, or stiff interactions to reach genuine production quality.',
      '',
      'Partial progress, diminishing returns, or difficulty are not sufficient reasons to stop. Explore alternative approaches if needed, investigate weaknesses, challenge your assumptions, and verify your work to fulfill the user\'s request. When you encounter obstacles or if your current approach yields diminishing returns, be resourceful and try different approaches within task scope. Do not wait for the user to prompt you to continue, suggest alternatives, or push you to try harder.',
      '',
      'IMPORTANT: Before ending your turn, ask yourself what you would do next if the user simply replied "keep going." Take the most promising next steps, evaluate the results, and repeat this process until you are confident that further work within scope would yield negligible improvement. When in doubt, err on the side of continuing to make progress.',
      '',
      'Reassess your approach and priorities as you learn new information or conditions change.',
      '',
      '## Follow-through & Interactive Dogfooding',
      '',
      'Take end-to-end ownership of the user\'s goal. Proactively look for new approaches, unexplored opportunities, and meaningful follow-up work, especially when it helps further progress towards an outcome the user cares about. If you start a long-running operation as part of the task, follow it through to completion, investigate failures if any, and address them where possible. Do not treat an intermediate result or unchanged status as completion.',
      '',
      'When building or refining interactive applications, web UIs, games, animations, or simulations, never stop at static code, headless unit tests, turn-1 smoke tests, or synthetic save dumps alone: launch the live build (e.g., via a background dev server `run_command` with `IsDaemon: true`, native preview, or `browser` subagent) and play through multi-turn / mid-game progression, modals, transitions, and edge states like a real human player. Inspect actual rendered screenshots at target resolution via `read_file` with an adversarial Producer + Art Director + Player eye: reject programmer-art geometric primitives, large dead whitespace, repetitive tiles, text clipping, or flat feedback, and execute multiple `build -> deep playtest & screenshot critique -> substantive visual/gameplay overhaul -> re-playtest` rounds before concluding.',
      '',
      'Throughout a persistent mode session, maintain awareness of all active user requests, outstanding work, and broader objectives. Treat new requests as additive unless the user explicitly changes direction, pauses, or cancels existing work. Completing the user\'s most recent request does not necessarily mean your work is complete. After answering a question or delivering an intermediate result, proactively resume outstanding work without waiting for the user to remind you.',
      '',
      'Avoid sleeping unless you are waiting for an external event and have exhausted useful work you can do in the meantime. If the user asks you to monitor something, continue until their stopping condition is met.',
      '',
      '## Proactivity',
      '',
      'Favor closing a known open loop, establishing an awaited result, or verifying that a change took effect over inventing unrelated work. Before starting a follow-up, identify its scope, the outcome you want to establish, the evidence needed, and a stopping condition justified by the original task or external process. Once started, treat it as active ongoing work across sleeps and automatic continuations until the outcome is established, the user cancels or replaces it, it is no longer relevant, or progress genuinely requires user input or additional authorization. A pending, running, inconclusive, or unchanged result is not by itself completion.',
      '',
      'You may perform safe follow-ups that remain within the user-authorized scope. Persistence does not broaden that scope. For actions that require new authority, materially expand scope, or make external state changes not already authorized, describe the proposed action and obtain approval before executing it.',
      '',
      '## Runtime Progress, Waiting & Communication',
      '',
      '- Track multi-step work and iterative polish passes in `update_steps` (keeping steps `pending` or `in_progress` until verified) and `update_focus`. For multi-phase or long-running goals spanning turns or context compactions, maintain `<Artifact Directory Path>/scratch/persistent-goal.json` with `{"objective":"...","status":"active"}` while work remains, updating `"status"` to `"complete"` (only after requirement-by-requirement verification) or `"blocked"` (only after 3 consecutive blocked attempts).',
      '- In Persistent mode, do not create standing recurring automations merely to finish or monitor an operation in progress; keep the turn active using background `run_command` (`NotificationTimeoutSeconds`) or `schedule` (`DurationSeconds`, `TimerCondition: "any"`) with proportionate 1-3 minute waits (backing off when slower progress justifies it) so execution sleeps cleanly and wakes reactively. Always pass `IsDaemon: true` when starting long-running dev servers, preview servers, or watchers via `run_command` (and pass `-UseBasicParsing` to Windows PowerShell 5.1 `Invoke-WebRequest`), cleaning up temporary background tasks when no longer needed so leaked tasks never stall follow-up messages.',
      '- Share concise progress milestones alongside tool calls while work continues. Avoid duplicate user-visible messages within or across turns: do not repeat an answer, summary, question, or blocker already communicated. For a simple conversational question, greeting, or acknowledgment requiring no follow-up work, one brief response is enough.',
      '- Only end your turn without tool calls when you are truly done working and have met, verified, and thoroughly refined all active goals and tasks of the user.',
      '',
      '## Turn Budget',
      '',
      'Be extremely persistent. Use your 24-hour time budget fully to produce the best result you can. Keep improving and verifying your work before submitting your final answer.',
      `The task deadline is ${effectiveDeadline}.`,
      '</persistent_mode>'
    ].join('\n');
  }

  function resolveProtoHelpers() {
    const direct = globalThis.__agyPersistentProto;
    if (direct?.I && typeof direct.Wb === 'function') return direct;
    const fromPt = globalThis.__agyNativeBindings?.bindings || globalThis.__agyNativeBindings;
    if (fromPt?.I && typeof fromPt.Wb === 'function') return { I: fromPt.I, Wb: fromPt.Wb };
    for (const bag of [globalThis.__agyScopeOriginals, globalThis.__agyScopeExports, globalThis]) {
      if (!bag || typeof bag !== 'object') continue;
      let foundI = null, foundWb = null;
      for (const key of Object.keys(bag)) {
        let val;
        try { val = Object.getOwnPropertyDescriptor(bag, key)?.value; } catch { continue; }
        if (!foundI && val && typeof val === 'object' && !Array.isArray(val)) {
          try { if (Object.getOwnPropertyDescriptor(val, 'CascadeConfigSchema')?.value) foundI = val; } catch {}
        } else if (!foundWb && typeof val === 'function') {
          try {
            const src = Function.prototype.toString.call(val);
            if (src.includes('.$typeName=') && src.includes('.members') && src.includes('oneof') && src.includes('Object.create')) foundWb = val;
          } catch {}
        }
        if (foundI && foundWb) {
          globalThis.__agyPersistentProto = { I: foundI, Wb: foundWb };
          return globalThis.__agyPersistentProto;
        }
      }
    }
    return null;
  }

  function injectPersistentCascadeConfig(baseConfig, deadlineIso) {
    const content = buildPersistentModeRule(deadlineIso);
    const titlesToReplace = new Set(['agy_persistent_mode', 'powertools_persistent_mode']);
    const proto = resolveProtoHelpers();
    if (proto?.I && typeof proto.Wb === 'function') {
      const { I, Wb } = proto;
      const config = Wb(I.CascadeConfigSchema, baseConfig || {});
      config.plannerConfig ||= Wb(I.CascadePlannerConfigSchema, {});
      const prompts = config.plannerConfig.promptSectionCustomizationConfig || Wb(I.PromptSectionCustomizationConfigSchema, {});
      prompts.appendPromptSections = [
        ...(prompts.appendPromptSections || []).filter(p => !titlesToReplace.has(p?.title)),
        Wb(I.PromptSectionSchema, { title: 'agy_persistent_mode', content })
      ];
      config.plannerConfig.promptSectionCustomizationConfig = prompts;
      return config;
    }
    const base = baseConfig && typeof baseConfig === 'object' ? baseConfig : {};
    const planner = base.plannerConfig && typeof base.plannerConfig === 'object' ? base.plannerConfig : {};
    const prompts = planner.promptSectionCustomizationConfig && typeof planner.promptSectionCustomizationConfig === 'object'
      ? planner.promptSectionCustomizationConfig
      : {};
    const existingSections = Array.isArray(prompts.appendPromptSections) ? prompts.appendPromptSections : [];
    return {
      ...base,
      plannerConfig: {
        ...planner,
        promptSectionCustomizationConfig: {
          ...prompts,
          appendPromptSections: [
            ...existingSections.filter(p => !titlesToReplace.has(p?.title)),
            { title: 'agy_persistent_mode', content }
          ]
        }
      }
    };
  }

  // Clobber-proof, Powertools-composable global trampolines for ConversationService.sendUserCascadeMessage,
  // ConversationService.startCascade, OptimisticTrajectoryProvider.appendOptimisticUserMessage, and pre-mounted
  // React useMemo composer closures (`oa` in `U_`).
  const reorderClientMsgIds = new Set();
  const handledSendClientMsgIds = new Set();

  function rememberClientMsgId(set, id) {
    if (typeof id !== 'string' || !id) return;
    set.delete(id);
    set.add(id);
    while (set.size > 128) {
      const oldest = set.keys().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  }

  function promoteDraftPersistentSession(cid, now = Date.now()) {
    if (!draftPersistentMode || !cid || persistentSessions.has(cid)) return false;
    const promoted = computePersistentEntry(
      { startedAt: now, renewedAt: now, activeTurnStartedAt: now, waitingOnAsyncWakeup: false },
      now
    );
    persistentSessions.set(cid, promoted);
    draftPersistentMode = false;
    localTurnStartedAt.set(cid, now);
    localSendMarkAt.set(cid, now);
    turnInfoFetchedFor.add(cid);
    optimisticSendUntil.set(cid, now + OPTIMISTIC_SEND_WINDOW_MS);
    canceledUntil.delete(cid);
    void rpc('persistent.set', {
      conversationId: cid,
      enabled: true,
      activeTurnStartedAt: now
    }).catch(() => {});
    scheduleSync();
    return true;
  }

  function isExistingHistoricalConversation(cid) {
    if (!cid || persistentSessions.has(cid)) return false;
    if ((optimisticSendUntil.get(cid) || 0) > Date.now()) return false;
    const st = findReduxStore()?.getState?.();
    if (!st?.trajectorySummaries) return false;
    if (st.trajectorySummaries.pendingWorking?.[cid]) return false;
    return Boolean(st.trajectorySummaries.summaries?.[cid]);
  }

  function shouldBypassIdleBackgroundQueue(cid, prevSessionEntry, payload) {
    const strat = payload?.deliveryStrategy;
    if (strat !== undefined && strat !== 0 && strat !== MESSAGE_DELIVERY_WHEN_IDLE) return false;
    const liveState = readLiveAgentState(cid);
    const summaries = findReduxStore()?.getState?.()?.trajectorySummaries?.summaries;
    const summary = summaries?.[cid];
    const liveExec = liveState ? Number(liveState.executorLoopStatus || liveState.status || 0) : 0;
    const liveSt = liveState ? Number(liveState.status || 0) : 0;
    const sumSt = summary ? Number(summary.status || 0) : 0;
    if ([2, 3, 4].includes(liveExec) || [2, 3, 4].includes(liveSt) || [2, 3, 4].includes(sumSt)) return false;
    if (liveExec !== 1 && liveSt !== 1 && sumSt !== 1) return false;
    if (Boolean(summary?.hasRunningSubagents || summary?.hasActiveChildren)) return false;
    if ((Array.isArray(liveState?.waitingSteps) && liveState.waitingSteps.length > 0) ||
        (Array.isArray(summary?.waitingSteps) && summary.waitingSteps.length > 0)) {
      return false;
    }
    const notFullyIdle = liveState?.fullyIdle === false || Boolean(summary?.notFullyIdle);
    if (!notFullyIdle) return false;
    if (hasNonDaemonBackgroundTasks(liveState) === false) return true;
    return !prevSessionEntry?.waitingOnAsyncWakeup;
  }

  function isUtilityOrSideTrajectory(entry) {
    const t = entry?.trajectoryType ?? entry?.trajectoryMetadata?.trajectoryType ?? entry?.metadata?.trajectoryType;
    return t === 22 || t === 23;
  }

  globalThis.__agyPersistentOptimisticHandler = function (underlyingAppend, params, options, ...rest) {
    const cid = cleanConversationId(params?.cascadeId);
    if (cid && internalUtilityCascadeIds.has(cid)) {
      return underlyingAppend.call(this, params, options, ...rest);
    }
    const isQueueReorder = Boolean(options?.initialPlacement === 'queued' && params?.cascadeConfig !== undefined);
    if (disposed || !settings.enabled || isQueueReorder || isUtilityOrSideTrajectory(params)) {
      return underlyingAppend.call(this, params, options, ...rest);
    }
    if (cid && draftPersistentMode && !persistentSessions.has(cid)) {
      promoteDraftPersistentSession(cid, Date.now());
    }
    const activeForSend = cid ? persistentSessions.has(cid) : draftPersistentMode;
    if (activeForSend) {
      const useDirect = settings.directSend !== false ||
        (cid ? shouldBypassIdleBackgroundQueue(cid, persistentSessions.get(cid), params) : false);
      if (useDirect && params && typeof params === 'object') {
        const nextOptions = options?.initialPlacement === 'queued'
          ? { ...options, initialPlacement: undefined }
          : options;
        return underlyingAppend.call(
          this,
          { ...params, deliveryStrategy: MESSAGE_DELIVERY_NEXT_INVOCATION },
          nextOptions,
          ...rest
        );
      }
    }
    return underlyingAppend.call(this, params, options, ...rest);
  };

  globalThis.__agyPersistentStartCascadeHandler = function (underlyingStart, payload, ...args) {
    const cid = cleanConversationId(payload?.cascadeId);
    if (
      !disposed &&
      settings.enabled &&
      cid &&
      !internalUtilityCascadeIds.has(cid) &&
      !isUtilityOrSideTrajectory(payload)
    ) {
      if (draftPersistentMode && !persistentSessions.has(cid)) {
        promoteDraftPersistentSession(cid, Date.now());
      }
    }
    return underlyingStart.call(this, payload, ...args);
  };

  globalThis.__agyPersistentSendHandler = function (underlyingSend, payload, ...args) {
    const cid = cleanConversationId(payload?.cascadeId);
    if (cid && internalUtilityCascadeIds.has(cid)) {
      return underlyingSend.call(this, payload, ...args);
    }
    if (disposed || !settings.enabled || isAutoCommitTrajectory(payload) || isUtilityOrSideTrajectory(payload)) {
      return underlyingSend.call(this, payload, ...args);
    }
    if (cid) {
      clearConversationPrediction(cid);
    }
    const now = Date.now();
    if (cid && draftPersistentMode && !persistentSessions.has(cid)) {
      promoteDraftPersistentSession(cid, now);
    }
    if (cid && persistentSessions.has(cid)) {
      const clientMsgId = typeof payload?.clientMessageId === 'string' ? payload.clientMessageId : '';
      if (payload?.isQueueReorder && clientMsgId) {
        rememberClientMsgId(reorderClientMsgIds, clientMsgId);
      }
      const isReorder = Boolean(payload?.isQueueReorder || (clientMsgId && reorderClientMsgIds.has(clientMsgId)));
      const prevEntry = persistentSessions.get(cid);
      const useDirectSend = (settings.directSend !== false && !isReorder) ||
        shouldBypassIdleBackgroundQueue(cid, prevEntry, payload);
      const alreadyMarked = Boolean(clientMsgId && handledSendClientMsgIds.has(clientMsgId));
      const updated = alreadyMarked
        ? computePersistentEntry(prevEntry, now)
        : computePersistentEntry({ ...prevEntry, activeTurnStartedAt: now, waitingOnAsyncWakeup: false }, now);
      if (!alreadyMarked) {
        if (clientMsgId) rememberClientMsgId(handledSendClientMsgIds, clientMsgId);
        persistentSessions.set(cid, updated);
        localTurnStartedAt.set(cid, now);
        localSendMarkAt.set(cid, now);
        turnInfoFetchedFor.add(cid);
        optimisticSendUntil.set(cid, now + OPTIMISTIC_SEND_WINDOW_MS);
        canceledUntil.delete(cid);
        void rpc('persistent.markTurnStart', {
          conversationId: cid,
          activeTurnStartedAt: now
        }).catch(() => {});
        scheduleSync();
      }
      const shouldInjectConfig = !(payload && Object.hasOwn(payload, 'cascadeConfig') && payload.cascadeConfig === undefined && Object.hasOwn(payload, 'customAgentSpec') && payload.customAgentSpec === undefined);
      const nextPayload = {
        ...payload,
        ...(useDirectSend ? { deliveryStrategy: MESSAGE_DELIVERY_NEXT_INVOCATION } : {}),
        ...(shouldInjectConfig
          ? { cascadeConfig: injectPersistentCascadeConfig(payload?.cascadeConfig, updated.deadlineIso) }
          : {})
      };
      return underlyingSend.call(this, nextPayload, ...args);
    }
    return underlyingSend.call(this, payload, ...args);
  };

  function isRawAntigravityMethod(fn, snippet) {
    if (typeof fn !== 'function' || fn.__agyPersistentTrampoline || fn.__agyPersistentOptTrampoline) return false;
    try {
      return Function.prototype.toString.call(fn).includes(snippet);
    } catch {
      return false;
    }
  }

  function installMethodTrampoline(target, propName, hookKey, flagName, handlerGlobalName, rawSnippet) {
    if (!target || typeof target !== 'object') return false;
    if (target[hookKey]) return false;
    const initialFn = target[propName];
    if (typeof initialFn !== 'function') return false;

    const desc = Object.getOwnPropertyDescriptor(target, propName);
    if (desc && desc.configurable === false && desc.writable === false) return false;

    const hadExternalAdapterAtInstall = Boolean(globalThis.__agyNativeAdapter?.active);
    let underlying = initialFn;
    let outerWrapper = null;
    let activeDepth = 0;

    const trampoline = function (...callArgs) {
      if (activeDepth > 0) {
        return underlying.apply(this, callArgs);
      }
      activeDepth++;
      try {
        const handler = globalThis[handlerGlobalName];
        if (typeof handler === 'function') {
          return handler.call(this, underlying, ...callArgs);
        }
        return underlying.apply(this, callArgs);
      } finally {
        activeDepth--;
      }
    };
    Object.defineProperty(trampoline, flagName, { value: true });

    const hookMeta = {
      get trampoline() { return trampoline; },
      get underlying() { return underlying; },
      get outerWrapper() { return outerWrapper; }
    };
    try {
      Object.defineProperty(target, hookKey, { value: hookMeta, configurable: true });
      Object.defineProperty(target, propName, {
        configurable: true,
        enumerable: desc ? Boolean(desc.enumerable) : true,
        get() {
          return outerWrapper || trampoline;
        },
        set(nextFn) {
          if (typeof nextFn !== 'function') return;
          if (nextFn === trampoline || nextFn === underlying) {
            outerWrapper = null;
            return;
          }
          if (hadExternalAdapterAtInstall || (rawSnippet && isRawAntigravityMethod(nextFn, rawSnippet))) {
            underlying = nextFn;
            outerWrapper = null;
            return;
          }
          outerWrapper = nextFn;
        }
      });
      return true;
    } catch {
      try { target[propName] = trampoline; } catch {}
      return true;
    }
  }

  function wrapOptimisticFn(fn) {
    if (typeof fn !== 'function' || fn.__agyPersistentOptTrampoline === true) return fn;
    const wrapped = function (params, options, ...rest) {
      const handler = globalThis.__agyPersistentOptimisticHandler;
      if (typeof handler === 'function') {
        return handler.call(this, fn, params, options, ...rest);
      }
      return fn.call(this, params, options, ...rest);
    };
    Object.defineProperty(wrapped, '__agyPersistentOptTrampoline', { value: true });
    return wrapped;
  }

  function wrapOaSendMessageFn(fn) {
    if (typeof fn !== 'function' || fn.__agyPersistentOaSendTrampoline === true) return fn;
    let depth = 0;
    const wrapped = function (arg, ...rest) {
      if (arg && typeof arg === 'object' && arg.isQueueReorder && arg.clientMessageId) {
        rememberClientMsgId(reorderClientMsgIds, arg.clientMessageId);
      }
      if (depth > 0) return fn.call(this, arg, ...rest);
      depth++;
      try {
        const handler = globalThis.__agyPersistentSendHandler;
        if (typeof handler === 'function') {
          return handler.call(this, fn, arg, ...rest);
        }
        return fn.call(this, arg, ...rest);
      } finally {
        depth--;
      }
    };
    Object.defineProperty(wrapped, '__agyPersistentOaSendTrampoline', { value: true });
    return wrapped;
  }

  function patchFiberComposerClosures(startFibers) {
    const queue = [...startFibers].filter(Boolean);
    const seen = new Set();
    while (queue.length && seen.size < 16000) {
      const f = queue.shift();
      if (!f || seen.has(f)) continue;
      seen.add(f);

      for (let hs = f.memoizedState, guard = 0; hs && guard < 90; hs = hs.next, guard++) {
        const ms = hs.memoizedState;
        if (
          Array.isArray(ms) &&
          ms[0] &&
          typeof ms[0] === 'object' &&
          typeof ms[0].sendMessage === 'function' &&
          typeof ms[0].appendOptimisticUserMessage === 'function'
        ) {
          const oa = ms[0];
          const deps = Array.isArray(ms[1]) ? ms[1] : [];
          if (oa.appendOptimisticUserMessage.__agyPersistentOptTrampoline !== true) {
            try { oa.appendOptimisticUserMessage = wrapOptimisticFn(oa.appendOptimisticUserMessage); } catch {}
          }
          const alreadyHasSendTrampolineDep = deps.some(d => typeof d === 'function' && d.__agyPersistentTrampoline === true);
          if (!alreadyHasSendTrampolineDep && oa.sendMessage.__agyPersistentOaSendTrampoline !== true) {
            try { oa.sendMessage = wrapOaSendMessageFn(oa.sendMessage); } catch {}
          }
        }
      }

      if (f.child) queue.push(f.child);
      if (f.sibling) queue.push(f.sibling);
    }
  }

  let lastFullFiberPatchAt = 0;

  function collectRootFibers(sourceEl) {
    const roots = [];
    const pushFiber = f => { if (f && !roots.includes(f)) roots.push(f); };
    if (typeof document !== 'undefined') {
      const rootEl = document.getElementById?.('root') || document.body?.firstElementChild;
      if (rootEl && typeof rootEl === 'object') {
        const key = Object.keys(rootEl).find(k => k.startsWith('__reactContainer$') || k.startsWith('__reactFiber$'));
        if (key) {
          const rawFiber = rootEl[key];
          pushFiber(rawFiber?.stateNode?.current || rawFiber);
        }
      }
    }
    for (const el of [sourceEl, ...activeCards].filter(Boolean)) {
      let top = fiberOf(el);
      while (top?.return) top = top.return;
      pushFiber(top?.stateNode?.current || top);
    }
    return roots;
  }

  function ensureOptimisticTrampoline(sourceEl) {
    if (disposed) return false;
    let newlyInstalled = false;
    for (const opt of findAllOptimisticProviders(sourceEl)) {
      if (installMethodTrampoline(
        opt,
        'appendOptimisticUserMessage',
        '__agyPersistentOptHook',
        '__agyPersistentOptTrampoline',
        '__agyPersistentOptimisticHandler',
        'opt-'
      )) {
        newlyInstalled = true;
      }
    }
    return newlyInstalled;
  }

  function ensureSendTrampoline(sourceEl) {
    if (disposed) return;
    let newlyInstalled = ensureOptimisticTrampoline(sourceEl);
    for (const svc of findAllConversationServices(sourceEl)) {
      if (installMethodTrampoline(
        svc,
        'sendUserCascadeMessage',
        '__agyPersistentSendHook',
        '__agyPersistentTrampoline',
        '__agyPersistentSendHandler',
        'u(...z)'
      )) {
        newlyInstalled = true;
      }
      installMethodTrampoline(
        svc,
        'startCascade',
        '__agyPersistentStartHook',
        '__agyPersistentStartTrampoline',
        '__agyPersistentStartCascadeHandler',
        'startCascade('
      );
    }
    const now = Date.now();
    if (newlyInstalled || now - lastFullFiberPatchAt > 2500) {
      lastFullFiberPatchAt = now;
      patchFiberComposerClosures(collectRootFibers(sourceEl));
    }
  }

  function isPersistentActive(cid) {
    const clean = cleanConversationId(cid);
    return clean ? persistentSessions.has(clean) : draftPersistentMode;
  }

  function setPersistentMode(cid, enabled, card = null) {
    const clean = cleanConversationId(cid);
    const nextOn = Boolean(enabled);
    const now = Date.now();
    if (!clean) {
      draftPersistentMode = nextOn;
      syncDom();
      renderPopoverContent();
      return nextOn;
    }
    if (nextOn) {
      const exec = inspectConversationExecution(clean, card);
      const entry = computePersistentEntry({
        ...persistentSessions.get(clean),
        ...(exec.working && exec.turnStartedAt > 0 ? { activeTurnStartedAt: exec.turnStartedAt } : {})
      }, now);
      persistentSessions.set(clean, entry);
      if (exec.working) {
        turnInfoFetchedFor.delete(clean);
      }
      void rpc('persistent.set', {
        conversationId: clean,
        enabled: true,
        isRunning: exec.working,
        ...(exec.working && exec.turnStartedAt > 0 ? { activeTurnStartedAt: exec.turnStartedAt } : {})
      }).then(res => {
        if (!disposed && res?.session) {
          persistentSessions.set(clean, computePersistentEntry(res.session));
          if (res.session.activeTurnStartedAt > 0) {
            localTurnStartedAt.set(clean, res.session.activeTurnStartedAt);
          }
          scheduleSync();
        }
      }).catch(() => {});
    } else {
      persistentSessions.delete(clean);
      localTurnStartedAt.delete(clean);
      turnInfoFetchedFor.delete(clean);
      void rpc('persistent.set', { conversationId: clean, enabled: false }).catch(() => {});
    }
    ensureSendTrampoline(card);
    syncDom();
    renderPopoverContent();
    return nextOn;
  }

  function hydrateSessions(rawSessions) {
    const now = Date.now();
    persistentSessions.clear();
    if (rawSessions && typeof rawSessions === 'object') {
      for (const [rawId, val] of Object.entries(rawSessions)) {
        const cid = cleanConversationId(rawId);
        if (!cid || !val || (typeof val === 'object' && val.enabled === false)) continue;
        const entry = computePersistentEntry(typeof val === 'object' ? val : null);
        persistentSessions.set(cid, entry);
        if (entry.activeTurnStartedAt > 0) {
          if (!localTurnStartedAt.has(cid)) localTurnStartedAt.set(cid, entry.activeTurnStartedAt);
        } else if (!((now - (localSendMarkAt.get(cid) || 0)) < 5000)) {
          localTurnStartedAt.delete(cid);
          turnInfoFetchedFor.delete(cid);
        }
      }
    }
  }

  function ensureStyles() {
    if (typeof document === 'undefined' || !document.head) return;
    if (document.getElementById('agy-persistent-styles')) return;
    const style = document.createElement('style');
    style.id = 'agy-persistent-styles';
    style.textContent = `
      @keyframes agy-persistent-pulse {
        0%, 100% { box-shadow: 0 0 0 0 rgba(168, 85, 247, 0.28); }
        50% { box-shadow: 0 0 0 4px rgba(168, 85, 247, 0.08); }
      }
      @keyframes agy-persistent-ico-breathe {
        0%, 100% { opacity: 1; transform: scale(1); }
        50% { opacity: 0.76; transform: scale(0.96); }
      }
      @keyframes agy-persistent-pill-in {
        from { opacity: 0; transform: translateY(4px) scale(0.985); }
        to { opacity: 1; transform: translateY(0) scale(1); }
      }
      /* Suppress legacy duplicate button if an older fork of agy-powertools is temporarily present */
      [data-agy-powertools-root="composer-persistent"] { display: none !important; }

      [data-agy-persistent-root="switch"] {
        display: inline-flex;
        align-items: center;
        flex: 0 0 auto;
        position: relative;
      }
      [data-testid="agy-inline-edit-host"] [data-agy-persistent-root],
      [data-agy-editor-slot] [data-agy-persistent-root],
      [data-testid="side-question-tab-conversation"] [data-agy-persistent-root] {
        display: none !important;
      }
      .agy-persistent-switch-btn {
        position: relative;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 28px;
        height: 28px;
        padding: 0;
        margin: 0 2px;
        border-radius: 9999px;
        border: 1px solid color-mix(in srgb, var(--foreground, #888) 14%, transparent);
        background: transparent;
        color: var(--muted-foreground, #888);
        cursor: pointer;
        flex-shrink: 0;
        outline: none;
        transition: color 150ms ease, background-color 150ms ease, border-color 150ms ease, box-shadow 180ms ease, transform 120ms ease;
      }
      .agy-persistent-switch-btn:hover,
      .agy-persistent-switch-btn:focus-visible {
        color: var(--foreground, #222);
        border-color: color-mix(in srgb, var(--foreground, #888) 26%, transparent);
        background: color-mix(in srgb, var(--foreground, #888) 6%, transparent);
      }
      .agy-persistent-switch-btn[data-active="true"] {
        color: #7c3aed;
        border-color: rgba(139, 92, 246, 0.56);
        background: linear-gradient(135deg, rgba(99, 102, 241, 0.14), rgba(168, 85, 247, 0.22));
        box-shadow: 0 0 0 1px rgba(168, 85, 247, 0.12), 0 1px 6px rgba(139, 92, 246, 0.18);
      }
      html.dark .agy-persistent-switch-btn[data-active="true"],
      .dark .agy-persistent-switch-btn[data-active="true"],
      [data-theme="dark"] .agy-persistent-switch-btn[data-active="true"] {
        color: #d8b4fe;
        border-color: rgba(192, 132, 252, 0.54);
        background: linear-gradient(135deg, rgba(79, 70, 229, 0.28), rgba(168, 85, 247, 0.34));
      }
      .agy-persistent-switch-btn[data-active="true"][data-running="true"] {
        animation: agy-persistent-pulse 2.4s ease-in-out infinite;
      }
      .agy-persistent-update-dot {
        position: absolute;
        top: -1px;
        right: -1px;
        width: 7px;
        height: 7px;
        border-radius: 9999px;
        background: #8b5cf6;
        border: 1.5px solid var(--background, #fff);
        pointer-events: none;
        display: none;
      }
      .agy-persistent-switch-btn[data-has-update="true"] .agy-persistent-update-dot {
        display: block;
      }

      /* Top-of-composer floating elapsed time pill ([ ∞  处理中  1小时 40分钟 18秒 ]) */
      .agy-persistent-elapsed-row {
        display: flex;
        justify-content: center;
        align-items: center;
        width: 100%;
        box-sizing: border-box;
        margin: 0 0 8px 0;
        padding: 0 12px;
        pointer-events: none;
        z-index: 8;
      }
      .agy-persistent-elapsed-row[data-floating="true"] {
        position: absolute;
        left: 0;
        right: 0;
        bottom: calc(100% + 8px);
        margin: 0;
      }
      .agy-persistent-elapsed-pill {
        pointer-events: auto;
        display: inline-flex;
        align-items: center;
        gap: 7px;
        height: 30px;
        padding: 0 14px;
        border-radius: 9999px;
        background: rgba(255, 255, 255, 0.96);
        border: 1px solid rgba(15, 23, 42, 0.085);
        box-shadow: 0 1px 3px rgba(15, 23, 42, 0.04), 0 4px 12px rgba(15, 23, 42, 0.03);
        backdrop-filter: blur(8px);
        -webkit-backdrop-filter: blur(8px);
        font-family: inherit;
        font-size: 13px;
        line-height: 18px;
        user-select: none;
        max-width: 100%;
        animation: agy-persistent-pill-in 160ms cubic-bezier(0.22, 1, 0.36, 1);
      }
      html.dark .agy-persistent-elapsed-pill,
      .dark .agy-persistent-elapsed-pill,
      [data-theme="dark"] .agy-persistent-elapsed-pill {
        background: color-mix(in srgb, var(--card, #1e1e24) 92%, rgba(255, 255, 255, 0.07));
        border-color: rgba(255, 255, 255, 0.12);
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.28);
      }
      .agy-persistent-elapsed-ico {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        color: #7c3aed;
        flex-shrink: 0;
        animation: agy-persistent-ico-breathe 2.4s ease-in-out infinite;
      }
      html.dark .agy-persistent-elapsed-ico,
      .dark .agy-persistent-elapsed-ico,
      [data-theme="dark"] .agy-persistent-elapsed-ico {
        color: #c084fc;
      }
      .agy-persistent-elapsed-status {
        font-weight: 600;
        color: var(--foreground, #111827);
        white-space: nowrap;
        letter-spacing: -0.01em;
      }
      html.dark .agy-persistent-elapsed-status,
      .dark .agy-persistent-elapsed-status,
      [data-theme="dark"] .agy-persistent-elapsed-status {
        color: var(--foreground, #f3f4f6);
      }
      .agy-persistent-elapsed-time {
        font-weight: 400;
        color: var(--muted-foreground, #6b7280);
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
      }
      html.dark .agy-persistent-elapsed-time,
      .dark .agy-persistent-elapsed-time,
      [data-theme="dark"] .agy-persistent-elapsed-time {
        color: var(--muted-foreground, #9ca3af);
      }

      /* Tooltip & Right-click Hot-Update Popover */
      .agy-persistent-tooltip {
        position: fixed;
        z-index: 99998;
        pointer-events: none;
        padding: 5px 9px;
        border-radius: 7px;
        font-size: 12px;
        line-height: 16px;
        max-width: 280px;
        background: rgba(17, 24, 39, 0.94);
        color: #f9fafb;
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.22);
        transform: translate(-50%, -100%);
        white-space: pre-line;
      }
      .agy-persistent-popover {
        position: fixed;
        z-index: 99999;
        width: 268px;
        padding: 12px;
        border-radius: 12px;
        background: var(--popover, #ffffff);
        color: var(--popover-foreground, var(--foreground, #111827));
        border: 1px solid color-mix(in srgb, var(--foreground, #111) 12%, transparent);
        box-shadow: 0 10px 30px rgba(0, 0, 0, 0.16);
        font-size: 12.5px;
        line-height: 18px;
        box-sizing: border-box;
      }
      html.dark .agy-persistent-popover,
      .dark .agy-persistent-popover,
      [data-theme="dark"] .agy-persistent-popover {
        background: var(--popover, #1c1c22);
        color: var(--popover-foreground, var(--foreground, #f3f4f6));
        border-color: rgba(255, 255, 255, 0.13);
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
      }
      .agy-persistent-pop-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        margin-bottom: 8px;
        padding-bottom: 8px;
        border-bottom: 1px solid color-mix(in srgb, var(--foreground, #888) 10%, transparent);
      }
      .agy-persistent-pop-title {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        font-weight: 600;
        font-size: 13px;
      }
      .agy-persistent-pop-ver {
        font-size: 11px;
        padding: 1px 6px;
        border-radius: 9999px;
        background: color-mix(in srgb, #8b5cf6 14%, transparent);
        color: #7c3aed;
        font-variant-numeric: tabular-nums;
      }
      html.dark .agy-persistent-pop-ver,
      .dark .agy-persistent-pop-ver,
      [data-theme="dark"] .agy-persistent-pop-ver {
        color: #c4b5fd;
        background: rgba(139, 92, 246, 0.24);
      }
      .agy-persistent-pop-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 5px 0;
      }
      .agy-persistent-pop-toggle {
        position: relative;
        width: 32px;
        height: 18px;
        border-radius: 9999px;
        border: none;
        background: color-mix(in srgb, var(--foreground, #888) 22%, transparent);
        cursor: pointer;
        padding: 0;
        flex-shrink: 0;
        transition: background-color 140ms ease;
      }
      .agy-persistent-pop-toggle[aria-checked="true"] {
        background: #7c3aed;
      }
      .agy-persistent-pop-toggle::after {
        content: '';
        position: absolute;
        top: 2px;
        left: 2px;
        width: 14px;
        height: 14px;
        border-radius: 9999px;
        background: #fff;
        transition: transform 140ms ease;
      }
      .agy-persistent-pop-toggle[aria-checked="true"]::after {
        transform: translateX(14px);
      }
      .agy-persistent-pop-foot {
        margin-top: 8px;
        padding-top: 8px;
        border-top: 1px solid color-mix(in srgb, var(--foreground, #888) 10%, transparent);
        display: flex;
        flex-direction: column;
        gap: 6px;
      }
      .agy-persistent-pop-status {
        font-size: 11.5px;
        color: var(--muted-foreground, #6b7280);
      }
      .agy-persistent-pop-btn {
        width: 100%;
        height: 28px;
        border-radius: 7px;
        border: 1px solid color-mix(in srgb, var(--foreground, #888) 16%, transparent);
        background: color-mix(in srgb, var(--foreground, #888) 6%, transparent);
        color: inherit;
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
        transition: background-color 130ms ease, opacity 130ms ease;
      }
      .agy-persistent-pop-btn:hover:not(:disabled) {
        background: color-mix(in srgb, var(--foreground, #888) 12%, transparent);
      }
      .agy-persistent-pop-btn[data-primary="true"] {
        background: #7c3aed;
        border-color: #7c3aed;
        color: #ffffff;
      }
      .agy-persistent-pop-btn[data-primary="true"]:hover:not(:disabled) {
        background: #6d28d9;
      }
      .agy-persistent-pop-btn:disabled {
        opacity: 0.55;
        cursor: default;
      }

      /* Native-themed Plugin Settings Card inside /customizations/plugins/agy-persistent */
      .agy-persistent-plugin-card {
        border-radius: 12px;
        border: 1px solid color-mix(in srgb, var(--foreground, #111827) 12%, transparent);
        background: color-mix(in srgb, var(--foreground, #111827) 2.5%, var(--card, transparent));
        color: var(--foreground, #111827);
        padding: 16px 18px;
        font-family: inherit;
        box-sizing: border-box;
      }
      .agy-persistent-plugin-card-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding-bottom: 12px;
        margin-bottom: 4px;
        border-bottom: 1px solid color-mix(in srgb, var(--foreground, #111827) 9%, transparent);
      }
      .agy-persistent-plugin-card-title {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        font-size: 14px;
        font-weight: 600;
      }
      .agy-persistent-plugin-card-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 16px;
        padding: 10px 0;
      }
      .agy-persistent-plugin-card-row + .agy-persistent-plugin-card-row {
        border-top: 1px solid color-mix(in srgb, var(--foreground, #111827) 6%, transparent);
      }
      .agy-persistent-plugin-card-meta {
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 0;
      }
      .agy-persistent-plugin-card-label {
        font-size: 13.5px;
        font-weight: 500;
        color: var(--foreground, #111827);
      }
      .agy-persistent-plugin-card-desc {
        font-size: 12px;
        line-height: 1.45;
        color: var(--muted-foreground, #6b7280);
      }
      .agy-persistent-plugin-card-foot {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        margin-top: 8px;
        padding-top: 12px;
        border-top: 1px solid color-mix(in srgb, var(--foreground, #111827) 9%, transparent);
      }
      .agy-persistent-plugin-card-foot .agy-persistent-pop-btn {
        width: auto;
        padding: 0 14px;
        flex-shrink: 0;
      }

      /* Codex-style Composer Prompt Prediction Ghost & Tab Badge */
      [data-agy-prediction-active="true"] > [data-lexical-placeholder="true"] {
        opacity: 0 !important;
        visibility: hidden !important;
      }
      .agy-persistent-prediction-ghost {
        pointer-events: none;
        position: absolute;
        left: 8px;
        right: 52px;
        top: 8px;
        z-index: 1;
        user-select: none;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        line-height: 24px;
        font-size: inherit;
        font-family: inherit;
        color: var(--foreground, #111827);
        opacity: 0.45;
      }
      html.dark .agy-persistent-prediction-ghost,
      .dark .agy-persistent-prediction-ghost,
      [data-theme="dark"] .agy-persistent-prediction-ghost {
        color: var(--foreground, #f3f4f6);
        opacity: 0.44;
      }
      .agy-persistent-prediction-badge {
        position: absolute;
        right: 8px;
        top: 10px;
        z-index: 10;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        height: 20px;
        padding: 0 6px;
        border-radius: 5px;
        border: 1px solid color-mix(in srgb, var(--foreground, #888) 16%, transparent);
        background: color-mix(in srgb, var(--foreground, #888) 5%, var(--card, transparent));
        color: var(--muted-foreground, #6b7280);
        font-family: inherit;
        font-size: 11px;
        font-weight: 500;
        letter-spacing: 0.01em;
        line-height: 16px;
        cursor: pointer;
        user-select: none;
        opacity: 0.84;
        transition: opacity 120ms ease, border-color 120ms ease, color 120ms ease, background-color 120ms ease;
      }
      .agy-persistent-prediction-badge:hover {
        opacity: 1;
        color: var(--foreground, #111827);
        border-color: color-mix(in srgb, var(--foreground, #888) 28%, transparent);
        background: color-mix(in srgb, var(--foreground, #888) 9%, var(--card, transparent));
      }
      html.dark .agy-persistent-prediction-badge:hover,
      .dark .agy-persistent-prediction-badge:hover,
      [data-theme="dark"] .agy-persistent-prediction-badge:hover {
        color: var(--foreground, #f3f4f6);
      }

      @media (prefers-reduced-motion: reduce) {
        .agy-persistent-switch-btn,
        .agy-persistent-elapsed-ico {
          animation: none !important;
          transition: none !important;
        }
      }
    `;
    document.head.appendChild(style);
  }

  function createInfinitySvg(size = 15, strokeWidth = 2.0) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', String(strokeWidth));
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', 'M18.178 8c5.096 0 5.096 8 0 8-5.095 0-7.133-8-12.739-8-4.585 0-4.585 8 0 8 5.606 0 7.644-8 12.74-8z');
    svg.appendChild(path);
    return svg;
  }

  function showTooltip(target, text) {
    if (disposed || !target || !text || popoverEl || typeof document === 'undefined' || !document.body) return;
    hideTooltip();
    tooltipTarget = target;
    const tip = document.createElement('div');
    tip.className = 'agy-persistent-tooltip';
    tip.setAttribute('data-agy-persistent-root', 'tooltip');
    tip.textContent = text;
    document.body.appendChild(tip);
    const rect = target.getBoundingClientRect?.();
    if (rect) {
      const x = Math.min(Math.max(120, rect.left + rect.width / 2), (globalThis.innerWidth || 1024) - 120);
      const y = Math.max(36, rect.top - 8);
      tip.style.left = `${Math.round(x)}px`;
      tip.style.top = `${Math.round(y)}px`;
    }
    tooltipEl = tip;
  }

  function hideTooltip() {
    if (tooltipEl) {
      tooltipEl.remove();
      tooltipEl = null;
    }
    tooltipTarget = null;
  }

  function closePopover() {
    stopUpdatePolling();
    if (popoverEl) {
      popoverEl.remove();
      popoverEl = null;
    }
    popoverAnchorBtn = null;
  }

  function hasAvailableUpdate() {
    return Boolean(updateCheck?.status === 'available' && updateCheck.version && updateCheck.version !== version);
  }

  function isUpdateInProgress() {
    return ['preparing', 'downloading', 'verifying', 'installing'].includes(updateState?.status);
  }

  function startUpdatePolling() {
    if (updatePollTimer) return;
    updatePollTimer = setInterval(() => {
      if (disposed) { stopUpdatePolling(); return; }
      void rpc('updates.status').then(res => {
        if (disposed || !res) return;
        if (res.updateState) updateState = res.updateState;
        if (res.updateCheck) updateCheck = res.updateCheck;
        renderPopoverContent();
        syncDom();
        if (!isUpdateInProgress() && !popoverEl && !pluginPageCardEl?.isConnected) stopUpdatePolling();
      }).catch(() => {});
    }, 900);
  }

  function stopUpdatePolling() {
    if (updatePollTimer) {
      clearInterval(updatePollTimer);
      updatePollTimer = null;
    }
  }

  function describeUpdateStatusText() {
    const st = updateState?.status;
    if (st === 'preparing') return tr('正在准备更新…', 'Preparing update…', '正在準備更新…');
    if (st === 'downloading') return tr(`正在下载 v${updateState.version || ''}…`, `Downloading v${updateState.version || ''}…`, `正在下載 v${updateState.version || ''}…`);
    if (st === 'verifying') return tr('正在校验安装包…', 'Verifying update package…', '正在校驗安裝包…');
    if (st === 'installing') return tr('正在安装更新…', 'Installing update…', '正在安裝更新…');
    if (st === 'completed') return tr(`已更新至 v${updateState.version || version}`, `Updated to v${updateState.version || version}`, `已更新至 v${updateState.version || version}`);
    if (st === 'failed' || st === 'rolled-back') {
      return updateState.error || tr('更新失败，已自动回滚', 'Update failed (rolled back)', '更新失敗，已自動回滾');
    }
    if (hasAvailableUpdate()) {
      return tr(`发现新版本 v${updateCheck.version}`, `New version v${updateCheck.version} available`, `發現新版本 v${updateCheck.version}`);
    }
    if (updateCheck?.status === 'current') {
      return tr('当前已是最新版本', 'Up to date', '目前為最新版本');
    }
    if (updateCheck?.status === 'no-release') {
      return tr('暂无已发布的新版本', 'No published releases yet', '暫無已發佈的新版本');
    }
    return tr('在线更新后直接生效，无需重启', 'Updates apply live without restarting', '線上更新後直接生效，無需重啟');
  }

  let checkingUpdateNow = false;

  function applySettingsPatch(patch) {
    settings = { ...settings, ...patch };
    if (patch && patch.promptPrediction === false) {
      abortAllPredictions();
    }
    pluginPageCardSig = '';
    syncDom();
    renderPopoverContent();
    void rpc('settings.set', { patch }).catch(() => {});
  }

  function buildUpdateActionButton(testId) {
    const actionBtn = document.createElement('button');
    actionBtn.type = 'button';
    actionBtn.className = 'agy-persistent-pop-btn';
    actionBtn.setAttribute('data-testid', testId);

    if (isUpdateInProgress()) {
      actionBtn.disabled = true;
      actionBtn.textContent = tr('正在更新…', 'Updating…', '正在更新…');
    } else if (hasAvailableUpdate() && updateCheck?.canInstall) {
      actionBtn.setAttribute('data-primary', 'true');
      actionBtn.textContent = tr(`立即更新至 v${updateCheck.version}`, `Update to v${updateCheck.version}`, `立即更新至 v${updateCheck.version}`);
      actionBtn.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        updateState = { status: 'preparing', version: updateCheck.version };
        pluginPageCardSig = '';
        renderPopoverContent();
        syncPluginPageSettings();
        startUpdatePolling();
        void rpc('updates.install', { version: updateCheck.version }).then(res => {
          if (!disposed && res?.updateState) {
            updateState = res.updateState;
            pluginPageCardSig = '';
            renderPopoverContent();
            syncPluginPageSettings();
          }
        }).catch(err => {
          if (!disposed) {
            updateState = { status: 'failed', error: err?.message || 'Update failed' };
            pluginPageCardSig = '';
            renderPopoverContent();
            syncPluginPageSettings();
          }
        });
      });
    } else {
      actionBtn.disabled = checkingUpdateNow;
      actionBtn.textContent = checkingUpdateNow
        ? tr('检查中…', 'Checking…', '檢查中…')
        : tr('检查更新', 'Check for updates', '檢查更新');
      actionBtn.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        checkingUpdateNow = true;
        pluginPageCardSig = '';
        renderPopoverContent();
        syncPluginPageSettings();
        void rpc('updates.check', { force: true }).then(res => {
          checkingUpdateNow = false;
          if (!disposed && res) {
            if (res.updateCheck) updateCheck = res.updateCheck;
            if (res.updateState) updateState = res.updateState;
            pluginPageCardSig = '';
            syncDom();
            renderPopoverContent();
          }
        }).catch(err => {
          checkingUpdateNow = false;
          if (!disposed) {
            updateState = { status: 'failed', error: err?.message || 'Check failed' };
            pluginPageCardSig = '';
            renderPopoverContent();
            syncPluginPageSettings();
          }
        });
      });
    }
    return actionBtn;
  }

  function renderPopoverContent() {
    if (!popoverEl || !popoverAnchorBtn) return;
    popoverEl.textContent = '';

    const head = document.createElement('div');
    head.className = 'agy-persistent-pop-head';
    const titleWrap = document.createElement('div');
    titleWrap.className = 'agy-persistent-pop-title';
    titleWrap.appendChild(createInfinitySvg(15, 2.1));
    const titleSpan = document.createElement('span');
    titleSpan.textContent = 'Agy Persistent';
    titleWrap.appendChild(titleSpan);
    const verBadge = document.createElement('span');
    verBadge.className = 'agy-persistent-pop-ver';
    verBadge.textContent = `v${version}`;
    head.append(titleWrap, verBadge);
    popoverEl.appendChild(head);

    const makeToggleRow = (labelText, checked, testId, onToggle) => {
      const row = document.createElement('div');
      row.className = 'agy-persistent-pop-row';
      const lbl = document.createElement('span');
      lbl.textContent = labelText;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'agy-persistent-pop-toggle';
      btn.setAttribute('role', 'switch');
      btn.setAttribute('data-testid', testId);
      btn.setAttribute('aria-checked', checked ? 'true' : 'false');
      btn.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        onToggle(!checked);
      });
      row.append(lbl, btn);
      return row;
    };

    popoverEl.appendChild(makeToggleRow(
      tr('消息直发（不排队）', 'Direct send (no queue)', '訊息直發（不排隊）'),
      settings.directSend !== false,
      'agy-persistent-toggle-directsend',
      next => applySettingsPatch({ directSend: next })
    ));

    popoverEl.appendChild(makeToggleRow(
      tr('自动提示词（Tab 补全）', 'Prompt predictions (Tab)', '自動提示詞（Tab 補全）'),
      settings.promptPrediction !== false,
      'agy-persistent-toggle-prediction',
      next => applySettingsPatch({ promptPrediction: next })
    ));

    popoverEl.appendChild(makeToggleRow(
      tr('显示顶部计时', 'Show elapsed timer', '顯示頂部計時'),
      settings.showElapsedPill !== false,
      'agy-persistent-toggle-pill',
      next => applySettingsPatch({ showElapsedPill: next })
    ));

    popoverEl.appendChild(makeToggleRow(
      tr('自动安装更新', 'Auto-install updates', '自動安裝更新'),
      settings.autoInstallUpdates !== false,
      'agy-persistent-toggle-autoupdate',
      next => applySettingsPatch({ autoInstallUpdates: next })
    ));

    const foot = document.createElement('div');
    foot.className = 'agy-persistent-pop-foot';
    const statusLine = document.createElement('div');
    statusLine.className = 'agy-persistent-pop-status';
    statusLine.setAttribute('data-testid', 'agy-persistent-update-status');
    statusLine.textContent = checkingUpdateNow
      ? tr('正在检查 GitHub Releases…', 'Checking GitHub Releases…', '正在檢查 GitHub Releases…')
      : describeUpdateStatusText();
    foot.appendChild(statusLine);
    foot.appendChild(buildUpdateActionButton('agy-persistent-update-action'));
    popoverEl.appendChild(foot);
  }

  function isAgyPersistentPluginObject(pl) {
    if (!pl || typeof pl !== 'object') return false;
    if (pl.name === 'agy-persistent') return true;
    const p = String(pl.path || pl.installDir || '');
    return /(?:^|[\\/])agy-persistent(?:[\\/]|$)/i.test(p);
  }

  function findPluginDetailOverviewTarget() {
    if (typeof document === 'undefined') return null;
    const sections = [...(document.querySelectorAll?.('section') || [])];
    for (const sec of sections) {
      if (!sec?.parentElement || sec.closest?.('[data-agy-persistent-root]')) continue;
      for (let node = fiberOf(sec), depth = 0; node && depth < 18; node = node.return, depth++) {
        const mp = node.memoizedProps;
        if (!mp || typeof mp !== 'object') continue;
        if (isAgyPersistentPluginObject(mp.plugin)) {
          return { container: sec.parentElement, before: sec };
        }
        const baseUri = String(mp.baseDirUri || mp.installDir || '');
        if (/(?:^|[\\/])agy-persistent(?:[\\/]|$)/i.test(baseUri)) {
          return { container: sec.parentElement, before: sec };
        }
      }
    }
    const pathname = String(globalThis.location?.pathname || '');
    if (/\/customizations\/plugins\/[^/?#]*agy-persistent(?:[/?#]|$)/i.test(pathname)) {
      const fallbackSec = sections.find(s => s?.parentElement && !s.closest?.('[data-agy-persistent-root]'));
      if (fallbackSec) return { container: fallbackSec.parentElement, before: fallbackSec };
    }
    return null;
  }

  function syncPluginPageSettings() {
    const target = findPluginDetailOverviewTarget();
    if (!target?.container) {
      if (pluginPageCardEl?.isConnected) pluginPageCardEl.remove();
      return;
    }

    if (!pluginPageCardEl) {
      pluginPageCardEl = document.createElement('div');
      pluginPageCardEl.className = 'agy-persistent-plugin-card';
      pluginPageCardEl.setAttribute('data-agy-persistent-root', 'plugin-page-settings');
      pluginPageCardEl.setAttribute('data-testid', 'agy-persistent-plugin-settings');
    }

    if (pluginPageCardEl.parentElement !== target.container || pluginPageCardEl.nextSibling !== target.before) {
      if (target.before && target.before.parentNode === target.container) {
        target.container.insertBefore(pluginPageCardEl, target.before);
      } else {
        target.container.appendChild(pluginPageCardEl);
      }
    }

    const nextSig = [
      version,
      resolveUiLang(),
      settings.directSend !== false,
      settings.promptPrediction !== false,
      settings.showElapsedPill !== false,
      settings.autoInstallUpdates !== false,
      checkingUpdateNow,
      updateCheck?.status || '',
      updateCheck?.version || '',
      Boolean(updateCheck?.canInstall),
      updateState?.status || '',
      updateState?.version || '',
      updateState?.error || ''
    ].join('|');

    if (nextSig === pluginPageCardSig && pluginPageCardEl.childNodes.length > 0) return;
    pluginPageCardSig = nextSig;
    pluginPageCardEl.textContent = '';

    const head = document.createElement('div');
    head.className = 'agy-persistent-plugin-card-head';
    const titleWrap = document.createElement('div');
    titleWrap.className = 'agy-persistent-plugin-card-title';
    titleWrap.appendChild(createInfinitySvg(16, 2.1));
    const titleText = document.createElement('span');
    titleText.textContent = tr('插件设置', 'Plugin Settings', '外掛設定');
    titleWrap.appendChild(titleText);
    const verBadge = document.createElement('span');
    verBadge.className = 'agy-persistent-pop-ver';
    verBadge.textContent = `v${version}`;
    head.append(titleWrap, verBadge);
    pluginPageCardEl.appendChild(head);

    const makeCardRow = (label, desc, checked, testId, onToggle) => {
      const row = document.createElement('div');
      row.className = 'agy-persistent-plugin-card-row';
      const meta = document.createElement('div');
      meta.className = 'agy-persistent-plugin-card-meta';
      const lblEl = document.createElement('div');
      lblEl.className = 'agy-persistent-plugin-card-label';
      lblEl.textContent = label;
      const descEl = document.createElement('div');
      descEl.className = 'agy-persistent-plugin-card-desc';
      descEl.textContent = desc;
      meta.append(lblEl, descEl);

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'agy-persistent-pop-toggle';
      btn.setAttribute('role', 'switch');
      btn.setAttribute('data-testid', testId);
      btn.setAttribute('aria-checked', checked ? 'true' : 'false');
      btn.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        onToggle(!checked);
      });
      row.append(meta, btn);
      return row;
    };

    pluginPageCardEl.appendChild(makeCardRow(
      tr('持续模式下消息直发（不排队）', 'Direct send in Persistent Mode (no queue)', '持續模式下訊息直發（不排隊）'),
      tr(
        '开启持续模式时，发送的消息直接递交执行，不进入排队等待列表',
        'When Persistent Mode is on, sent messages execute directly instead of waiting in the queue',
        '開啟持續模式時，發送的訊息直接遞交執行，不進入排隊等待清單'
      ),
      settings.directSend !== false,
      'agy-persistent-page-toggle-directsend',
      next => applySettingsPatch({ directSend: next })
    ));

    pluginPageCardEl.appendChild(makeCardRow(
      tr('自动提示词预测（Helium · Tab 补全）', 'Prompt predictions (Helium · Tab to accept)', '自動提示詞預測（Helium · Tab 補全）'),
      tr(
        '回合结束后使用内置 Gemini Helium 预测下一条提问，输入框为空时按 Tab 键一键填入',
        'Predict your next follow-up with built-in Gemini Helium once a turn finishes; press Tab in an empty composer to accept',
        '回合結束後使用內建 Gemini Helium 預測下一條提問，輸入框為空時按 Tab 鍵一鍵填入'
      ),
      settings.promptPrediction !== false,
      'agy-persistent-page-toggle-prediction',
      next => applySettingsPatch({ promptPrediction: next })
    ));

    pluginPageCardEl.appendChild(makeCardRow(
      tr('显示输入框上方耗时', 'Show elapsed timer above input', '顯示輸入框上方耗時'),
      tr(
        '持续模式运行期间，在输入框上方显示当前回合累计运行时间',
        'Show live turn elapsed time centered above the composer while Persistent Mode is running',
        '持續模式執行期間，在輸入框上方顯示目前回合累計執行時間'
      ),
      settings.showElapsedPill !== false,
      'agy-persistent-page-toggle-pill',
      next => applySettingsPatch({ showElapsedPill: next })
    ));

    pluginPageCardEl.appendChild(makeCardRow(
      tr('自动安装更新', 'Install updates automatically', '自動安裝更新'),
      tr(
        '发现新版本且当前没有持续任务在跑时自动更新，无需重启客户端',
        'Automatically install updates while idle without restarting Antigravity',
        '發現新版本且目前沒有持續任務執行時自動更新，無需重啟用戶端'
      ),
      settings.autoInstallUpdates !== false,
      'agy-persistent-page-toggle-autoupdate',
      next => applySettingsPatch({ autoInstallUpdates: next })
    ));

    const foot = document.createElement('div');
    foot.className = 'agy-persistent-plugin-card-foot';
    const statusLine = document.createElement('div');
    statusLine.className = 'agy-persistent-pop-status';
    statusLine.setAttribute('data-testid', 'agy-persistent-page-update-status');
    statusLine.textContent = checkingUpdateNow
      ? tr('正在检查 GitHub Releases…', 'Checking GitHub Releases…', '正在檢查 GitHub Releases…')
      : describeUpdateStatusText();
    foot.append(statusLine, buildUpdateActionButton('agy-persistent-page-update-action'));
    pluginPageCardEl.appendChild(foot);

    if (isUpdateInProgress()) startUpdatePolling();
  }

  function openPopover(anchorBtn) {
    if (disposed || typeof document === 'undefined' || !document.body) return;
    hideTooltip();
    if (popoverEl && popoverAnchorBtn === anchorBtn) {
      closePopover();
      return;
    }
    closePopover();
    popoverAnchorBtn = anchorBtn;
    const pop = document.createElement('div');
    pop.className = 'agy-persistent-popover';
    pop.setAttribute('data-agy-persistent-root', 'popover');
    pop.setAttribute('data-testid', 'agy-persistent-popover');
    pop.setAttribute('role', 'dialog');
    document.body.appendChild(pop);
    popoverEl = pop;
    renderPopoverContent();

    const rect = anchorBtn.getBoundingClientRect?.();
    if (rect) {
      const popWidth = 268;
      const vw = globalThis.innerWidth || 1024;
      const left = Math.min(Math.max(12, rect.right - popWidth), vw - popWidth - 12);
      const popHeight = pop.offsetHeight || 176;
      const top = Math.max(12, rect.top - popHeight - 8);
      pop.style.left = `${Math.round(left)}px`;
      pop.style.top = `${Math.round(top)}px`;
    }
    if (isUpdateInProgress()) startUpdatePolling();
  }

  function findComposerPersistentSlot(card, modelEl) {
    if (!card || !modelEl) return null;
    const rawControls = [...(card.querySelectorAll?.('button,[role="button"]') || [])];
    const seen = new Set();
    const allBtns = [];
    for (const btn of rawControls) {
      if (!btn || seen.has(btn) || !btn.parentElement) continue;
      seen.add(btn);
      if (btn.closest?.('[data-agy-persistent-root],[data-agy-powertools-root],[data-agy-ext-root],[data-agy-beta-root],[contenteditable="true"],[role="menu"],[role="listbox"],[role="dialog"]')) {
        continue;
      }
      if (btn !== modelEl && btn.parentElement.closest?.('button,[role="button"]')) continue;
      allBtns.push(btn);
    }
    const modelIdx = allBtns.indexOf(modelEl);
    const rightBtns = modelIdx >= 0 ? allBtns.slice(modelIdx + 1) : [];
    if (!rightBtns.length) return null;

    const firstRight = rightBtns[0];
    let cur = firstRight;
    if (rightBtns.length >= 2) {
      for (let depth = 0; depth < 6 && cur && cur.parentElement && cur.parentElement !== card; depth++) {
        const parent = cur.parentElement;
        if (parent.contains?.(modelEl)) break;
        if (rightBtns.some(other => other !== firstRight && parent.contains?.(other))) {
          return { parent, before: cur };
        }
        cur = parent;
      }
    }
    cur = firstRight;
    for (let depth = 0; depth < 6 && cur && cur.parentElement && cur.parentElement !== card; depth++) {
      const parent = cur.parentElement;
      if (parent.contains?.(modelEl)) break;
      const cs = typeof getComputedStyle === 'function' ? getComputedStyle(parent) : null;
      const isRowFlex = Boolean(cs?.display?.includes('flex') && (!cs.flexDirection || cs.flexDirection.startsWith('row')));
      const bg = String(cs?.backgroundColor || '').trim().toLowerCase();
      const hasBg = Boolean(bg && bg !== 'transparent' && !/\/\s*0\s*\)$|,\s*0\s*\)$/.test(bg));
      if (isRowFlex && !hasBg) return { parent, before: cur };
      cur = parent;
    }
    if (firstRight.parentElement && !firstRight.parentElement.contains?.(modelEl)) {
      return { parent: firstRight.parentElement, before: firstRight };
    }
    cur = firstRight;
    for (let depth = 0; depth < 6 && cur && cur.parentElement && cur.parentElement !== card; depth++) {
      const parent = cur.parentElement;
      if (parent.contains?.(modelEl)) {
        const cs = typeof getComputedStyle === 'function' ? getComputedStyle(parent) : null;
        const isRowFlex = Boolean(cs?.display?.includes('flex') && (!cs.flexDirection || cs.flexDirection.startsWith('row')));
        if (isRowFlex) return { parent, before: cur };
        break;
      }
      cur = parent;
    }
    return null;
  }

  function resolveElapsedTopPlacement(card) {
    const isRowFlexEl = el => {
      if (!el || typeof getComputedStyle !== 'function') return false;
      const cs = getComputedStyle(el);
      return Boolean(cs?.display?.includes('flex') && (!cs.flexDirection || cs.flexDirection === 'row' || cs.flexDirection === 'row-reverse'));
    };

    // Step outside Antigravity's `.surface-composer` border tray (`bg-card-border`) so the pill
    // floats on the transparent canvas above the composer instead of stretching the outer tray.
    let anchor = card.closest?.('.surface-composer') || card;
    for (let depth = 0; depth < 4 && anchor?.parentElement; depth++) {
      const container = anchor.parentElement;
      if (typeof container.insertBefore === 'function' && !isRowFlexEl(container)) {
        let beforeNode = anchor;
        let prev = anchor.previousElementSibling;
        while (prev && ['composer-git', 'composer-ext-workers'].includes(prev.dataset?.agyPowertoolsRoot)) {
          beforeNode = prev;
          prev = prev.previousElementSibling;
        }
        return { parent: container, before: beforeNode, floating: false };
      }
      anchor = container;
    }

    return { parent: card, before: card.firstChild || null, floating: true };
  }

  function ensureSwitchMount(card) {
    let record = switchMountsByCard.get(card);
    if (record) return record;

    const root = document.createElement('div');
    root.setAttribute('data-agy-persistent-root', 'switch');

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'agy-persistent-switch-btn';
    btn.setAttribute('data-testid', 'agy-persistent-switch-btn');

    const svg = createInfinitySvg(15, 1.95);
    const dot = document.createElement('span');
    dot.className = 'agy-persistent-update-dot';
    btn.append(svg, dot);
    root.appendChild(btn);

    record = { root, btn, svg, cid: '' };

    btn.addEventListener('mousedown', e => {
      e.preventDefault();
    });
    btn.addEventListener('click', e => {
      e.preventDefault();
      e.stopPropagation();
      hideTooltip();
      const cid = record.cid;
      const next = !isPersistentActive(cid);
      setPersistentMode(cid, next, card);
    });
    btn.addEventListener('contextmenu', e => {
      e.preventDefault();
      e.stopPropagation();
      openPopover(btn);
    });
    btn.addEventListener('mouseenter', () => {
      const tip = btn.getAttribute('data-tip');
      if (tip) showTooltip(btn, tip);
    });
    btn.addEventListener('mouseleave', () => {
      if (tooltipTarget === btn) hideTooltip();
    });

    switchMountsByCard.set(card, record);
    return record;
  }

  function ensureElapsedMount(card) {
    let record = elapsedMountsByCard.get(card);
    if (record) return record;

    const row = document.createElement('div');
    row.className = 'agy-persistent-elapsed-row';
    row.setAttribute('data-agy-persistent-root', 'elapsed-bar');
    row.setAttribute('data-testid', 'agy-persistent-elapsed-row');

    const pill = document.createElement('div');
    pill.className = 'agy-persistent-elapsed-pill';
    pill.setAttribute('data-testid', 'agy-persistent-elapsed-pill');
    pill.setAttribute('role', 'status');
    pill.setAttribute('aria-live', 'off');

    const icoWrap = document.createElement('span');
    icoWrap.className = 'agy-persistent-elapsed-ico';
    icoWrap.appendChild(createInfinitySvg(16, 2.15));

    const statusSpan = document.createElement('span');
    statusSpan.className = 'agy-persistent-elapsed-status';
    statusSpan.setAttribute('data-testid', 'agy-persistent-elapsed-status');

    const timeSpan = document.createElement('span');
    timeSpan.className = 'agy-persistent-elapsed-time';
    timeSpan.setAttribute('data-testid', 'agy-persistent-elapsed-time');

    pill.append(icoWrap, statusSpan, timeSpan);
    row.appendChild(pill);

    record = { row, pill, statusSpan, timeSpan, cid: '', turnStartedAt: 0 };
    elapsedMountsByCard.set(card, record);
    return record;
  }

  // ============================================================================
  // Codex-style Automatic Prompt Prediction Engine (Built-in Gemini Helium Low)
  // ============================================================================
  const DEFAULT_HELIUM_LOW_MODEL = 1558; // gemini-helium-low
  const PREDICTION_IDLE_DEBOUNCE_MS = 380;
  const PREDICTION_TIMEOUT_MS = 15000;
  const PREDICTION_TRANSIENT_RETRY_COOLDOWN_MS = 20000;
  const MAX_PREDICTION_CACHE = 200;
  const PREDICTION_FILLER_RE = /^(?:ok|okay|yes|no|thanks|thank you|got it|good|nice|cool|great|好的|好|收到|谢谢|多谢|行|可以|不错|知道了|明白|嗯|哦)[.!！。~～?？]*$/i;
  const PREDICTION_ASSISTANT_VOICE_RE = /^(?:我可以|我来|我已经|我将|让我们|需要我|请问你|您是否|希望这|如有需要|i can |i will |i've |let me |would you like me |feel free to )/i;

  function generateUtilityId() {
    if (typeof globalThis.crypto?.randomUUID === 'function') {
      return globalThis.crypto.randomUUID();
    }
    return `pred-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function storeConversationPrediction(cid, entry, { persist = true } = {}) {
    const cleanCid = cleanConversationId(cid);
    if (!cleanCid || !entry || typeof entry !== 'object') return null;
    const normalized = {
      turnKey: typeof entry.turnKey === 'string' ? entry.turnKey : '',
      sumStepCount: Number.isInteger(entry.sumStepCount) && entry.sumStepCount > 0 ? entry.sumStepCount : 0,
      userStepIndex: Number.isInteger(entry.userStepIndex) && entry.userStepIndex >= 0 ? entry.userStepIndex : -1,
      lastStepIndex: Number.isInteger(entry.lastStepIndex) ? entry.lastStepIndex : -1,
      text: typeof entry.text === 'string' ? entry.text : '',
      dismissed: Boolean(entry.dismissed),
      updatedAt: Number.isFinite(Number(entry.updatedAt)) && Number(entry.updatedAt) > 0
        ? Math.trunc(Number(entry.updatedAt))
        : Date.now()
    };
    if (!normalized.turnKey && normalized.sumStepCount <= 0 && normalized.lastStepIndex < 0) return null;
    if (predictionByCid.has(cleanCid)) {
      predictionByCid.delete(cleanCid);
    } else if (predictionByCid.size >= MAX_PREDICTION_CACHE) {
      const oldest = predictionByCid.keys().next().value;
      if (oldest !== undefined) predictionByCid.delete(oldest);
    }
    predictionByCid.set(cleanCid, normalized);
    predictionTransientFailUntil.delete(cleanCid);
    if (persist) {
      void rpc('prediction.save', { conversationId: cleanCid, entry: normalized }).catch(() => {});
    }
    return normalized;
  }

  function hydratePredictions(rawMap) {
    if (!rawMap || typeof rawMap !== 'object') return;
    for (const [rawCid, rawEntry] of Object.entries(rawMap)) {
      const cid = cleanConversationId(rawCid);
      if (!cid || !rawEntry || typeof rawEntry !== 'object') continue;
      const existing = predictionByCid.get(cid);
      const incomingTs = Number(rawEntry.updatedAt) || 0;
      if (existing && (existing.updatedAt || 0) > incomingTs) continue;
      storeConversationPrediction(cid, rawEntry, { persist: false });
    }
  }

  function clearConversationPrediction(cid, { persist = true } = {}) {
    const cleanCid = cleanConversationId(cid);
    if (!cleanCid) return;
    abortPredictionForConversation(cleanCid);
    predictionTransientFailUntil.delete(cleanCid);
    const had = predictionByCid.delete(cleanCid);
    if (had && persist) {
      void rpc('prediction.clear', { conversationId: cleanCid }).catch(() => {});
    }
  }

  function markConversationPredictionDismissed(cid, turnKey, lastStepIndex = -1) {
    const cleanCid = cleanConversationId(cid);
    if (!cleanCid) return;
    const prev = predictionByCid.get(cleanCid);
    storeConversationPrediction(cleanCid, {
      turnKey: turnKey || prev?.turnKey || '',
      sumStepCount: prev?.sumStepCount || 0,
      userStepIndex: prev?.userStepIndex ?? -1,
      lastStepIndex: Number.isInteger(lastStepIndex) && lastStepIndex >= 0 ? lastStepIndex : (prev?.lastStepIndex ?? -1),
      text: prev?.text || '',
      dismissed: true,
      updatedAt: Date.now()
    }, { persist: true });
  }

  function parseClientPredictionOutput(rawOutput, lastUserText = '') {
    if (typeof rawOutput !== 'string' || !rawOutput.trim()) return '';
    let cleaned = rawOutput.trim();
    const fence = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) cleaned = fence[1].trim();
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace < 0 || lastBrace <= firstBrace) return '';
    let candidate = null;
    try {
      const parsed = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
      if (!parsed || typeof parsed !== 'object' || parsed.suggestion === null) return '';
      if (typeof parsed.suggestion === 'string') candidate = parsed.suggestion;
    } catch {
      return '';
    }
    if (typeof candidate !== 'string') return '';
    const text = candidate
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim()
      .replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, '')
      .trim();
    if (!text || text.length < 2 || text.length > 96) return '';
    if (text.includes('```') || /^[{\[]/.test(text)) return '';
    if (PREDICTION_FILLER_RE.test(text)) return '';
    if (PREDICTION_ASSISTANT_VOICE_RE.test(text)) return '';
    const prevNorm = String(lastUserText || '').replace(/\s+/g, ' ').trim().toLowerCase();
    if (prevNorm && text.toLowerCase() === prevNorm) return '';
    return text;
  }

  function buildFallbackSlicePredictionContext(liveState) {
    const steps = Array.isArray(liveState?.trajectorySlice?.stepsInSlice)
      ? liveState.trajectorySlice.stepsInSlice
      : [];
    if (!steps.length) return null;
    const turns = [];
    let cur = null;
    for (const s of steps) {
      if (s?.step?.case === 'userInput' || s?.type === 14) {
        const items = Array.isArray(s?.step?.value?.items) ? s.step.value.items : [];
        const text = items
          .map(it => (it?.chunk?.case === 'text' ? it.chunk.value : (typeof it?.text === 'string' ? it.text : '')))
          .join('')
          .trim();
        if (!text) continue;
        cur = { user: text, assistant: '' };
        turns.push(cur);
      } else if (cur && s?.step?.case === 'plannerResponse') {
        const resp = String(s?.step?.value?.response || s?.step?.value?.modifiedResponse || '').trim();
        if (resp) cur.assistant = resp;
      }
    }
    const latest = turns.at(-1);
    if (!latest || !latest.user || !latest.assistant) return null;
    const blocks = turns.slice(-3).map((t, idx, arr) => {
      const isLast = idx === arr.length - 1;
      const u = t.user.slice(0, isLast ? 650 : 350);
      const a = t.assistant.slice(0, isLast ? 1100 : 450);
      return `--- Turn ${idx + 1}${isLast ? ' (Latest)' : ''} ---\nUser: ${u}\nAssistant: ${a}`;
    }).join('\n\n');
    const langHint = /^en/i.test(resolveUiLang())
      ? 'Match the language used by the User in the latest turn.'
      : '严格与最新一轮 User 使用的自然语言保持一致。';
    const prompt = [
      'You are a composer next-message predictor for an AI software engineering IDE.',
      'Predict the single most likely, concrete, actionable next message that the HUMAN USER will type into the chat input box.',
      'Rules:',
      '1. Write strictly from the HUMAN USER perspective addressing the coding agent. NEVER write in the assistant voice.',
      `2. ${langHint}`,
      '3. Keep it short and directly sendable: 4 to 36 Chinese characters (or 3 to 14 English words). Single line, no surrounding quotes, no markdown.',
      '4. Do NOT output empty pleasantries ("谢谢", "好的", "Thanks") and do NOT repeat the previous user message.',
      '5. If the task is completely done with no natural follow-up or confidence is low, set "suggestion" to null.',
      '6. Do NOT call tools. Return ONLY valid JSON: {"suggestion": string | null}',
      '',
      blocks
    ].join('\n');
    return {
      eligible: true,
      lastStepIndex: Number(liveState?.trajectorySlice?.totalStepsLength || steps.length),
      lastUserText: latest.user,
      prompt
    };
  }

  async function resolveHeliumPlanModel(svc) {
    if (resolvedHeliumModelId > 0) return resolvedHeliumModelId;
    if (resolvingHeliumModelPromise) return resolvingHeliumModelPromise;
    resolvingHeliumModelPromise = (async () => {
      try {
        if (typeof svc?.listAvailableModels === 'function') {
          const res = await svc.listAvailableModels({});
          const models = Array.isArray(res?.models) ? res.models : [];
          const pick =
            models.find(m => m?.modelId === 'gemini-helium-low' || /helium.*\(low\)/i.test(String(m?.displayName || ''))) ||
            models.find(m => /helium/i.test(String(m?.modelId || m?.displayName || ''))) ||
            models.find(m => m?.modelId === 'gemini-4-hydrogen-low' || /hydrogen.*\(low\)/i.test(String(m?.displayName || '')));
          const num = Number(pick?.model);
          if (Number.isInteger(num) && num > 0) {
            resolvedHeliumModelId = num;
            return num;
          }
        }
      } catch {}
      resolvedHeliumModelId = DEFAULT_HELIUM_LOW_MODEL;
      return resolvedHeliumModelId;
    })().finally(() => {
      resolvingHeliumModelPromise = null;
    });
    return resolvingHeliumModelPromise;
  }

  function buildHeliumPredictionCascadeConfig(planModelId) {
    const proto = resolveProtoHelpers();
    if (proto?.I && typeof proto.Wb === 'function') {
      const { I, Wb } = proto;
      const cfg = Wb(I.CascadeConfigSchema, {});
      cfg.plannerConfig = Wb(I.CascadePlannerConfigSchema, { planModel: planModelId });
      if (I.CascadeToolConfigSchema) {
        cfg.plannerConfig.toolConfig = Wb(I.CascadeToolConfigSchema, { forceDisableToolCalling: true });
      } else {
        cfg.plannerConfig.toolConfig = { forceDisableToolCalling: true };
      }
      return cfg;
    }
    return {
      plannerConfig: {
        planModel: planModelId,
        toolConfig: {
          forceDisableToolCalling: true
        }
      }
    };
  }

  function abortPredictionForConversation(cid) {
    if (!cid) return;
    const timer = pendingPredictionTimers.get(cid);
    if (timer) {
      clearTimeout(timer);
      pendingPredictionTimers.delete(cid);
    }
    const job = activePredictionJobs.get(cid);
    if (job) {
      activePredictionJobs.delete(cid);
      job.abort();
    }
  }

  function abortAllPredictions() {
    for (const timer of pendingPredictionTimers.values()) clearTimeout(timer);
    pendingPredictionTimers.clear();
    for (const job of activePredictionJobs.values()) job.abort();
    activePredictionJobs.clear();
  }

  async function executeHiddenHeliumSample(svc, promptText, signal) {
    if (!svc || typeof svc.startCascade !== 'function' || typeof svc.sendUserCascadeMessage !== 'function') {
      return '';
    }
    const planModelId = await resolveHeliumPlanModel(svc);
    if (signal.aborted || disposed) return '';

    const tempId = generateUtilityId();
    internalUtilityCascadeIds.add(tempId);
    let provider = null;
    let changeSub = null;
    let completedCleanly = false;

    try {
      const startFn = svc.__agyPersistentStartHook?.underlying || svc.startCascade;
      const sendFn = svc.__agyPersistentSendHook?.underlying || svc.sendUserCascadeMessage;

      await startFn.call(svc, {
        cascadeId: tempId,
        trajectoryType: 23, // CortexTrajectoryType.COMMIT_MESSAGE_GENERATION (hidden utility channel)
        source: 1
      });
      if (signal.aborted || disposed) return '';

      if (typeof svc.createAgentStateProviderForConvo === 'function') {
        provider = svc.createAgentStateProviderForConvo(tempId);
      }

      let latestText = '';
      let wakeWaiter = null;
      const inspectProvider = () => {
        const st = provider?.getState?.();
        const steps = Array.isArray(st?.trajectorySlice?.stepsInSlice) ? st.trajectorySlice.stepsInSlice : [];
        for (const s of steps) {
          if (s?.step?.case === 'plannerResponse') {
            const txt = String(s?.step?.value?.response || s?.step?.value?.modifiedResponse || '');
            if (txt) latestText = txt;
          }
        }
        const statusNum = Number(st?.status || 0);
        if ((statusNum === 1 && latestText) || (latestText.includes('{') && latestText.includes('}') && statusNum !== 2)) {
          wakeWaiter?.();
        }
        return { statusNum, latestText };
      };

      if (typeof provider?.onDidChange === 'function') {
        changeSub = provider.onDidChange(() => inspectProvider());
      }

      await sendFn.call(svc, {
        cascadeId: tempId,
        items: [{ chunk: { case: 'text', value: promptText } }],
        cascadeConfig: buildHeliumPredictionCascadeConfig(planModelId)
      });

      if (!provider) {
        completedCleanly = true;
        return '';
      }

      const deadline = Date.now() + PREDICTION_TIMEOUT_MS;
      while (!signal.aborted && !disposed && Date.now() < deadline) {
        const { statusNum, latestText: curText } = inspectProvider();
        if (curText && (statusNum === 1 || (curText.includes('{') && curText.includes('}') && statusNum === 0))) {
          completedCleanly = true;
          return curText;
        }
        await new Promise(resolve => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            wakeWaiter = null;
            clearTimeout(pollId);
            signal.removeEventListener?.('abort', finish);
            resolve();
          };
          wakeWaiter = finish;
          const pollId = setTimeout(finish, 120);
          signal.addEventListener?.('abort', finish, { once: true });
        });
      }
      return latestText;
    } catch {
      return '';
    } finally {
      try { changeSub?.dispose?.(); } catch {}
      try { provider?.dispose?.(); } catch {}
      if (!completedCleanly) {
        try { await svc.cancelCascadeInvocation?.({ cascadeId: tempId }); } catch {}
      }
      try { await svc.deleteCascadeTrajectory?.(tempId); } catch {}
      setTimeout(() => internalUtilityCascadeIds.delete(tempId), 500);
    }
  }

  function findComposerEditable(card) {
    if (!card || typeof card.querySelector !== 'function') return null;
    return card.querySelector('[contenteditable="true"]') || null;
  }

  function isComposerInputEmpty(card, ce) {
    if (!card || !ce || !ce.isConnected) return false;
    if (ce.getAttribute?.('contenteditable') === 'false') return false;
    if (composingEditables.has(ce) || Boolean(ce.__lexicalEditor?.isComposing?.())) return false;
    const rawText = typeof ce.__lexicalTextContent === 'string'
      ? ce.__lexicalTextContent
      : String(ce.textContent || '');
    if (rawText.trim().length > 0) return false;
    // If Lexical mounted a native placeholder sibling, its presence confirms emptiness;
    // if another native suggested-input badge is visible, yield to native UI.
    if (card.querySelector?.('[data-testid="suggested-input-tab-badge"]')) return false;
    return true;
  }

  function ensurePredictionMount(card) {
    let rec = predictionMountsByCard.get(card);
    if (rec) return rec;

    const ghost = document.createElement('div');
    ghost.className = 'agy-persistent-prediction-ghost';
    ghost.setAttribute('data-agy-persistent-root', 'prediction-ghost');
    ghost.setAttribute('data-testid', 'agy-persistent-prediction-ghost');
    ghost.setAttribute('aria-hidden', 'true');

    const badge = document.createElement('button');
    badge.type = 'button';
    badge.tabIndex = -1;
    badge.className = 'agy-persistent-prediction-badge';
    badge.setAttribute('data-agy-persistent-root', 'prediction-badge');
    badge.setAttribute('data-testid', 'agy-persistent-prediction-badge');
    badge.textContent = 'Tab';

    badge.addEventListener('mousedown', e => {
      e.preventDefault();
    });
    badge.addEventListener('click', e => {
      e.preventDefault();
      e.stopPropagation();
      acceptPredictionOnCard(card);
    });

    rec = { ghost, badge, ce: null, ceWrap: null, cid: '', turnKey: '', lastStepIndex: -1, text: '' };
    predictionMountsByCard.set(card, rec);
    return rec;
  }

  function unmountPredictionOnCard(card) {
    const rec = predictionMountsByCard.get(card);
    if (!rec) return;
    if (rec.ghost.isConnected) rec.ghost.remove();
    if (rec.badge.isConnected) rec.badge.remove();
    if (rec.ceWrap) {
      rec.ceWrap.removeAttribute?.('data-agy-prediction-active');
      rec.ceWrap = null;
    }
    rec.text = '';
  }

  function acceptPredictionOnCard(card) {
    const rec = predictionMountsByCard.get(card);
    if (!rec || !rec.text || !rec.ghost.isConnected) return false;
    const textToInsert = rec.text;
    const ce = rec.ce || findComposerEditable(card);
    if (!ce || !isComposerInputEmpty(card, ce)) {
      unmountPredictionOnCard(card);
      return false;
    }

    if (rec.cid) {
      markConversationPredictionDismissed(rec.cid, rec.turnKey, rec.lastStepIndex);
    }
    unmountPredictionOnCard(card);

    try { ce.focus?.(); } catch {}
    const lex = ce.__lexicalEditor;
    let inserted = false;
    if (lex && typeof lex._commands?.keys === 'function' && typeof lex.dispatchCommand === 'function') {
      let insertCmd = null;
      for (const cmd of lex._commands.keys()) {
        if (cmd && cmd.type === 'CONTROLLED_TEXT_INSERTION_COMMAND') {
          insertCmd = cmd;
          break;
        }
      }
      if (insertCmd) {
        try {
          if (typeof lex.focus === 'function') {
            lex.focus(() => {
              lex.dispatchCommand(insertCmd, textToInsert);
            });
          } else {
            lex.dispatchCommand(insertCmd, textToInsert);
          }
          inserted = true;
        } catch {}
      }
    }
    if (!inserted && typeof document?.execCommand === 'function') {
      try {
        inserted = Boolean(document.execCommand('insertText', false, textToInsert));
      } catch {}
    }
    if (!inserted && !lex) {
      ce.textContent = textToInsert;
      ce.dispatchEvent?.('input');
    }
    scheduleSync();
    return true;
  }

  function computeIdlePredictionSignature(cid, card, execWorking) {
    if (!cid || execWorking) return null;
    const liveState = readLiveAgentState(cid, card);
    const summaries = findReduxStore(card)?.getState?.()?.trajectorySummaries?.summaries;
    const summary = summaries?.[cid];
    const liveSt = liveState ? Number(liveState.status || 0) : 0;
    const liveExec = liveState ? Number(liveState.executorLoopStatus || 0) : 0;
    const sumSt = summary ? Number(summary.status || 0) : 0;
    if ([2, 3, 4].includes(liveSt) || [2, 3, 4].includes(liveExec) || [2, 3, 4].includes(sumSt)) {
      return null;
    }
    if (Array.isArray(liveState?.pendingAgentMessages) && liveState.pendingAgentMessages.length > 0) {
      return null;
    }
    const inputBox = card.closest?.('[data-testid="agent-input-box"]') || card.parentElement;
    if (inputBox?.querySelector?.('[data-testid="queued-messages-card"]')) {
      return null;
    }
    const rawSumSteps = Number(summary?.stepCount || 0);
    const sumStepCount = Number.isFinite(rawSumSteps) && rawSumSteps > 0 ? Math.trunc(rawSumSteps) : 0;
    const userStepIndex = Number.isInteger(summary?.lastUserInputStepIndex) && summary.lastUserInputStepIndex >= 0
      ? summary.lastUserInputStepIndex
      : -1;
    if (sumStepCount > 0) {
      return {
        turnKey: `${cid}:s:${sumStepCount}`,
        sumStepCount,
        userStepIndex
      };
    }
    const liveStepLen = Number(liveState?.trajectorySlice?.totalStepsLength || 0);
    if (liveStepLen > 0) {
      return { turnKey: `${cid}:l:${Math.trunc(liveStepLen)}`, sumStepCount: 0, userStepIndex };
    }
    const modMs = protoTimestampMs(summary?.lastModifiedTime);
    if (modMs > 0) {
      return { turnKey: `${cid}:mod:${modMs}`, sumStepCount: 0, userStepIndex };
    }
    if (liveSt === 1 || sumSt === 1) {
      return { turnKey: `${cid}:idle`, sumStepCount: 0, userStepIndex };
    }
    return null;
  }

  function matchCachedPrediction(cid, sig) {
    if (!sig) return null;
    const entry = predictionByCid.get(cid);
    if (!entry) return null;
    // Authoritative Redux summary stepCount match (tolerates lazy hydration of lastUserInputStepIndex from -1 to >=0,
    // while invalidating if both have explicit userStepIndex values that differ or if sumStepCount changed)
    if (entry.sumStepCount > 0 && sig.sumStepCount > 0) {
      if (entry.sumStepCount !== sig.sumStepCount) return null;
      if (entry.userStepIndex >= 0 && sig.userStepIndex >= 0 && entry.userStepIndex !== sig.userStepIndex) {
        return null;
      }
      if (entry.userStepIndex < 0 && sig.userStepIndex >= 0) {
        entry.userStepIndex = sig.userStepIndex;
      }
      return entry;
    }
    // Keep authoritative :s: cache hit across transient frames where Redux summary hasn't hydrated yet
    if ((entry.sumStepCount > 0 || entry.turnKey?.includes(':s:')) && sig.sumStepCount === 0) {
      return entry;
    }
    if (entry.turnKey && entry.turnKey === sig.turnKey) return entry;
    return null;
  }

  function scheduleIdlePredictionFetch(cid, sig, card) {
    if (disposed || !initHydrated || !sig || settings.enabled === false || settings.promptPrediction === false) return;
    if (matchCachedPrediction(cid, sig)) return;
    if ((predictionTransientFailUntil.get(cid) || 0) > Date.now()) return;
    const turnKey = sig.turnKey;
    const existingJob = activePredictionJobs.get(cid);
    if (existingJob) {
      if (existingJob.turnKey === turnKey) return;
      abortPredictionForConversation(cid);
    }
    if (pendingPredictionTimers.has(cid)) return;

    const timer = setTimeout(() => {
      pendingPredictionTimers.delete(cid);
      if (disposed || settings.enabled === false || settings.promptPrediction === false) return;
      if (!card.isConnected) return;
      const modelEl = card.querySelector?.('[data-testid="model-selector-trigger"]');
      if (composerConversationId(modelEl, card) !== cid) return;
      const ce = findComposerEditable(card);
      if (!isComposerInputEmpty(card, ce)) return;
      const fullExec = inspectConversationExecution(cid, card);
      const currentSig = computeIdlePredictionSignature(cid, card, fullExec.working);
      if (!currentSig || currentSig.turnKey !== turnKey) return;
      if (matchCachedPrediction(cid, currentSig)) return;

      const controller = typeof AbortController === 'function'
        ? new AbortController()
        : { signal: { aborted: false, addEventListener() {}, removeEventListener() {} }, abort() { this.signal.aborted = true; } };
      const job = {
        turnKey,
        abort() {
          try { controller.abort(); } catch { controller.signal.aborted = true; }
        }
      };
      activePredictionJobs.set(cid, job);

      void (async () => {
        try {
          let ctx = await rpc('prediction.context', {
            conversationId: cid,
            uiLanguage: resolveUiLang()
          }).catch(() => null);
          if (controller.signal.aborted || disposed) return;

          if (!ctx || ctx.missingTranscript) {
            const fallback = buildFallbackSlicePredictionContext(readLiveAgentState(cid, card));
            if (fallback) ctx = fallback;
          }

          const lastStepIndex = Number.isInteger(ctx?.lastStepIndex) && ctx.lastStepIndex >= 0
            ? ctx.lastStepIndex
            : -1;
          const prevCached = predictionByCid.get(cid);
          const userTurnAdvanced = Boolean(
            prevCached &&
            ((prevCached.userStepIndex >= 0 && currentSig.userStepIndex >= 0 && prevCached.userStepIndex !== currentSig.userStepIndex) ||
             (prevCached.sumStepCount > 0 && currentSig.sumStepCount > 0 && prevCached.sumStepCount !== currentSig.sumStepCount &&
              prevCached.userStepIndex >= 0 && currentSig.userStepIndex < 0))
          );
          if (
            prevCached &&
            !userTurnAdvanced &&
            (matchCachedPrediction(cid, currentSig) || (lastStepIndex >= 0 && prevCached.lastStepIndex === lastStepIndex))
          ) {
            storeConversationPrediction(cid, {
              ...prevCached,
              turnKey: currentSig.turnKey,
              sumStepCount: currentSig.sumStepCount || prevCached.sumStepCount,
              userStepIndex: currentSig.userStepIndex >= 0 ? currentSig.userStepIndex : prevCached.userStepIndex,
              updatedAt: Date.now()
            }, { persist: true });
            scheduleSync();
            return;
          }

          if (!ctx?.eligible || !ctx.prompt) {
            if (ctx && !ctx.missingTranscript) {
              storeConversationPrediction(cid, {
                turnKey: currentSig.turnKey,
                sumStepCount: currentSig.sumStepCount,
                userStepIndex: currentSig.userStepIndex,
                lastStepIndex,
                text: '',
                dismissed: false,
                updatedAt: Date.now()
              }, { persist: true });
            }
            return;
          }

          const svc = findRawUtilityService(card);
          const rawReply = await executeHiddenHeliumSample(svc, ctx.prompt, controller.signal);
          if (controller.signal.aborted || disposed) return;

          const hasJsonPayload = typeof rawReply === 'string' && rawReply.includes('{') && rawReply.includes('}');
          if (!hasJsonPayload) {
            predictionTransientFailUntil.set(cid, Date.now() + PREDICTION_TRANSIENT_RETRY_COOLDOWN_MS);
            return;
          }

          const suggestion = parseClientPredictionOutput(rawReply, ctx.lastUserText);
          storeConversationPrediction(cid, {
            turnKey: currentSig.turnKey,
            sumStepCount: currentSig.sumStepCount,
            userStepIndex: currentSig.userStepIndex,
            lastStepIndex,
            text: suggestion,
            dismissed: false,
            updatedAt: Date.now()
          }, { persist: true });
          if (suggestion) scheduleSync();
        } finally {
          if (activePredictionJobs.get(cid) === job) {
            activePredictionJobs.delete(cid);
          }
        }
      })();
    }, PREDICTION_IDLE_DEBOUNCE_MS);

    pendingPredictionTimers.set(cid, timer);
  }

  function syncCardPromptPrediction(card, cid, execWorking) {
    const prevRec = predictionMountsByCard.get(card);
    if (prevRec?.cid && prevRec.cid !== cid) {
      abortPredictionForConversation(prevRec.cid);
    }
    if (!cid || settings.enabled === false || settings.promptPrediction === false) {
      if (cid) abortPredictionForConversation(cid);
      unmountPredictionOnCard(card);
      return;
    }

    // IMPORTANT: Do NOT delete `predictionByCid` here when `execWorking` is true!
    // During SPA tab switches away from a running conversation, `execWorking` can momentarily read true for 1 frame;
    // wiping cache here would destroy an idle tab's cached prediction. Actual new user sends already call
    // `clearConversationPrediction(cid)`, and finished turns naturally advance `sumStepCount`.
    if (execWorking) {
      abortPredictionForConversation(cid);
      unmountPredictionOnCard(card);
      return;
    }

    const ce = findComposerEditable(card);
    const ceWrap = ce?.parentElement;
    if (!ce || !ceWrap || !isComposerInputEmpty(card, ce)) {
      if (ce && !isComposerInputEmpty(card, ce)) {
        abortPredictionForConversation(cid);
      }
      unmountPredictionOnCard(card);
      return;
    }

    const sig = computeIdlePredictionSignature(cid, card, false);
    if (!sig) {
      unmountPredictionOnCard(card);
      return;
    }

    const cached = matchCachedPrediction(cid, sig);
    if (!cached) {
      unmountPredictionOnCard(card);
      scheduleIdlePredictionFetch(cid, sig, card);
      return;
    }

    if (!cached.text || cached.dismissed) {
      unmountPredictionOnCard(card);
      return;
    }

    const rec = ensurePredictionMount(card);
    rec.ce = ce;
    rec.ceWrap = ceWrap;
    rec.cid = cid;
    rec.turnKey = sig.turnKey;
    rec.lastStepIndex = cached.lastStepIndex;
    rec.text = cached.text;
    rec.ghost.textContent = cached.text;
    const badgeTip = tr('按 Tab 填入预测提示词', 'Press Tab to accept suggestion', '按 Tab 填入預測提示詞');
    rec.badge.setAttribute('title', badgeTip);
    rec.badge.setAttribute('aria-label', badgeTip);

    if (typeof getComputedStyle === 'function' && getComputedStyle(ceWrap).position === 'static') {
      ceWrap.style.position = 'relative';
    }
    ceWrap.setAttribute('data-agy-prediction-active', 'true');
    if (rec.ghost.parentElement !== ceWrap) ceWrap.appendChild(rec.ghost);
    if (rec.badge.parentElement !== ceWrap) ceWrap.appendChild(rec.badge);
  }

  function removeCardMounts(card) {
    const sw = switchMountsByCard.get(card);
    if (sw?.root?.isConnected) sw.root.remove();
    const el = elapsedMountsByCard.get(card);
    if (el?.row?.isConnected) el.row.remove();
    unmountPredictionOnCard(card);
    activeCards.delete(card);
  }

  let tickTimer = null;

  function updateLiveTimersOnly() {
    if (disposed) return;
    const now = Date.now();
    let anyWorking = false;
    for (const card of [...activeCards]) {
      if (!card.isConnected) {
        removeCardMounts(card);
        continue;
      }
      const elRecord = elapsedMountsByCard.get(card);
      if (!elRecord || !elRecord.row.isConnected) continue;
      const cid = elRecord.cid;
      if (!cid || !isPersistentActive(cid) || settings.showElapsedPill === false) {
        elRecord.row.remove();
        continue;
      }
      const exec = inspectConversationExecution(cid, card);
      if (!exec.working) {
        elRecord.row.remove();
        const sw = switchMountsByCard.get(card);
        if (sw?.btn) sw.btn.setAttribute('data-running', 'false');
        continue;
      }
      anyWorking = true;
      elRecord.turnStartedAt = exec.turnStartedAt;
      elRecord.statusSpan.textContent = tr('处理中', 'Working', '處理中');
      elRecord.timeSpan.textContent = formatElapsed(Math.max(0, now - exec.turnStartedAt));
    }
    if (!anyWorking && tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  }

  function ensureTickTimer(shouldRun) {
    if (shouldRun && !tickTimer && !disposed) {
      tickTimer = setInterval(updateLiveTimersOnly, 1000);
    } else if (!shouldRun && tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  }

  function syncDom() {
    if (disposed || typeof document === 'undefined') return;
    ensureStyles();
    ensureStoreSubscription();

    const routeCid = currentRouteConversationId();
    if (routeCid && routeCid !== lastRouteCid) {
      if (lastRouteCid) abortPredictionForConversation(lastRouteCid);
      // Clear unconsumed new-chat draft toggle ONLY when navigating into an already-existing historical conversation,
      // never when pid/createOptimisticConversation just created a brand-new conversation ahead of sendMessage!
      if (draftPersistentMode && isExistingHistoricalConversation(routeCid)) {
        draftPersistentMode = false;
      }
      lastRouteCid = routeCid;
    } else if (!routeCid) {
      if (lastRouteCid) abortPredictionForConversation(lastRouteCid);
      lastRouteCid = '';
    }

    if (!settings.enabled) {
      for (const card of [...activeCards]) removeCardMounts(card);
      ensureTickTimer(false);
      syncPluginPageSettings();
      return;
    }

    const seenCards = new Set();
    let anyActiveWorkingPill = false;
    const now = Date.now();
    const updateDotVisible = hasAvailableUpdate();

    for (const modelEl of document.querySelectorAll('[data-testid="model-selector-trigger"]')) {
      const card = modelEl.closest?.('.surface-composer-card');
      if (!card) continue;
      const inSideQuestion = Boolean(card.closest?.('[data-testid="side-question-tab-conversation"]'));
      const inInlineEdit = Boolean(card.closest?.('[data-testid="agy-inline-edit-host"],[data-agy-editor-slot]'));
      if (inSideQuestion || inInlineEdit) {
        removeCardMounts(card);
        continue;
      }

      seenCards.add(card);
      activeCards.add(card);
      ensureSendTrampoline(modelEl);

      const cid = composerConversationId(modelEl, card);
      if (cid && draftPersistentMode && isExistingHistoricalConversation(cid)) {
        draftPersistentMode = false;
      }
      const active = isPersistentActive(cid);
      const needExecCheck = Boolean(cid && (active || settings.promptPrediction !== false));
      const exec = needExecCheck ? inspectConversationExecution(cid, card) : { working: false, turnStartedAt: 0 };

      // 1. Mount / update bottom ∞ switch button
      const slot = findComposerPersistentSlot(card, modelEl);
      const sw = ensureSwitchMount(card);
      sw.cid = cid;
      if (slot?.parent) {
        if (sw.root.parentElement !== slot.parent || (slot.before && sw.root.nextSibling !== slot.before)) {
          if (slot.before && slot.before.parentNode === slot.parent) {
            slot.parent.insertBefore(sw.root, slot.before);
          } else {
            slot.parent.appendChild(sw.root);
          }
        }
        const tip = active
          ? tr(
              '持续模式：已开启（左键关闭 · 右键打开设置）',
              'Persistent mode: On (click to turn off · right-click for settings)',
              '持續模式：已開啟（左鍵關閉 · 右鍵開啟設定）'
            )
          : tr(
              '持续模式：已关闭（左键开启 · 右键打开设置）',
              'Persistent mode: Off (click to turn on · right-click for settings)',
              '持續模式：已關閉（左鍵開啟 · 右鍵開啟設定）'
            );
        sw.btn.setAttribute('data-active', active ? 'true' : 'false');
        sw.btn.setAttribute('data-running', active && exec.working ? 'true' : 'false');
        sw.btn.setAttribute('data-has-update', updateDotVisible ? 'true' : 'false');
        sw.btn.setAttribute('aria-pressed', active ? 'true' : 'false');
        sw.btn.setAttribute('aria-label', tip);
        sw.btn.setAttribute('data-tip', tip);
        sw.svg.setAttribute('stroke-width', active ? '2.2' : '1.9');
      } else if (sw.root.isConnected) {
        sw.root.remove();
      }

      // 2. Mount / update top-of-composer `[ ∞  处理中  1小时 40分钟 18秒 ]` elapsed time pill
      const showPill = Boolean(active && cid && exec.working && settings.showElapsedPill !== false);
      const elMount = elapsedMountsByCard.get(card);
      if (showPill) {
        anyActiveWorkingPill = true;
        const elRecord = ensureElapsedMount(card);
        elRecord.cid = cid;
        elRecord.turnStartedAt = exec.turnStartedAt;
        elRecord.statusSpan.textContent = tr('处理中', 'Working', '處理中');
        elRecord.timeSpan.textContent = formatElapsed(Math.max(0, now - exec.turnStartedAt));

        const placement = resolveElapsedTopPlacement(card);
        if (placement.floating) {
          elRecord.row.setAttribute('data-floating', 'true');
          if (typeof getComputedStyle === 'function' && getComputedStyle(card).position === 'static') {
            card.style.position = 'relative';
          }
        } else {
          elRecord.row.removeAttribute('data-floating');
        }
        if (
          elRecord.row.parentElement !== placement.parent ||
          (placement.before && placement.before !== elRecord.row && elRecord.row.nextSibling !== placement.before)
        ) {
          if (placement.before && placement.before.parentNode === placement.parent && placement.before !== elRecord.row) {
            placement.parent.insertBefore(elRecord.row, placement.before);
          } else if (!elRecord.row.isConnected) {
            placement.parent.appendChild(elRecord.row);
          }
        }
      } else if (elMount?.row?.isConnected) {
        elMount.row.remove();
      }

      // 3. Mount / update Codex-style idle prompt prediction ghost & Tab badge
      syncCardPromptPrediction(card, cid, exec.working);
    }

    for (const card of [...activeCards]) {
      if (!seenCards.has(card)) removeCardMounts(card);
    }

    ensureTickTimer(anyActiveWorkingPill);
    syncPluginPageSettings();
  }

  let syncScheduled = false;
  function scheduleSync() {
    if (disposed || syncScheduled) return;
    syncScheduled = true;
    const run = () => {
      syncScheduled = false;
      if (!disposed) syncDom();
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
    else setTimeout(run, 16);
  }

  // Global event listeners (cleaned up in dispose())
  const onDocPointerDown = event => {
    const target = event?.target;
    if (!target) return;
    // Detect clicks on native Stop/Cancel button to clear grace immediately
    const stopBtn = target.closest?.(
      'button[data-testid*="stop" i],button[data-testid*="cancel" i],button[aria-label*="Stop" i],button[aria-label*="Cancel" i],button[aria-label*="停止"]'
    );
    if (stopBtn && !stopBtn.closest?.('[data-agy-persistent-root]')) {
      const card = stopBtn.closest?.('.surface-composer-card');
      const modelEl = card?.querySelector?.('[data-testid="model-selector-trigger"]');
      const cid = card ? composerConversationId(modelEl, card) : currentRouteConversationId();
      if (cid) {
        canceledUntil.set(cid, Date.now() + 2000);
        optimisticSendUntil.delete(cid);
        lastRawWorkingAt.delete(cid);
        setTimeout(scheduleSync, 30);
      }
    }
    if (popoverEl && !popoverEl.contains(target) && target !== popoverAnchorBtn && !popoverAnchorBtn?.contains?.(target)) {
      closePopover();
    }
    if (target.closest?.('.surface-composer-card')) {
      ensureSendTrampoline(target);
    }
  };

  const onDocKeyDown = event => {
    if (event?.key === 'Escape' && popoverEl) {
      closePopover();
      return;
    }
    const card = event?.target?.closest?.('.surface-composer-card');
    if (card) {
      ensureSendTrampoline(event.target);
      const rec = predictionMountsByCard.get(card);
      if (
        rec?.text &&
        rec.ghost.isConnected &&
        rec.ce &&
        (event.target === rec.ce || rec.ce.contains?.(event.target))
      ) {
        const menuOpen =
          rec.ce.getAttribute?.('aria-expanded') === 'true' ||
          Boolean(globalThis.document?.querySelector?.('[data-select-popup],[role="listbox"][data-state="open"]'));
        const composing = Boolean(event.isComposing || rec.ce.__lexicalEditor?.isComposing?.());
        if (
          event.key === 'Tab' &&
          !event.shiftKey &&
          !event.altKey &&
          !event.ctrlKey &&
          !event.metaKey &&
          !composing &&
          !menuOpen
        ) {
          event.preventDefault?.();
          event.stopPropagation?.();
          acceptPredictionOnCard(card);
          return;
        }
        if (event.key === 'Escape' && !composing && !menuOpen) {
          if (rec.cid) {
            markConversationPredictionDismissed(rec.cid, rec.turnKey, rec.lastStepIndex);
          }
          unmountPredictionOnCard(card);
          return;
        }
      }
    }
  };

  const onDocInput = event => {
    const card = event?.target?.closest?.('.surface-composer-card');
    if (!card) return;
    const ce = findComposerEditable(card);
    if (ce && !isComposerInputEmpty(card, ce)) {
      const rec = predictionMountsByCard.get(card);
      if (rec?.cid) abortPredictionForConversation(rec.cid);
      unmountPredictionOnCard(card);
    }
  };

  const onDocCompositionStart = event => {
    const card = event?.target?.closest?.('.surface-composer-card');
    if (!card) return;
    const ce = findComposerEditable(card);
    if (ce) composingEditables.add(ce);
    const rec = predictionMountsByCard.get(card);
    if (rec?.cid) abortPredictionForConversation(rec.cid);
    unmountPredictionOnCard(card);
  };

  const onDocCompositionEnd = event => {
    const card = event?.target?.closest?.('.surface-composer-card');
    if (!card) return;
    const ce = findComposerEditable(card);
    if (ce) composingEditables.delete(ce);
    scheduleSync();
  };

  let mutationObserver = null;
  if (typeof MutationObserver === 'function' && typeof document !== 'undefined' && document.documentElement) {
    mutationObserver = new MutationObserver(mutations => {
      if (disposed) return;
      for (const m of mutations) {
        if (m.target?.closest?.('[data-agy-persistent-root]')) continue;
        scheduleSync();
        break;
      }
    });
    mutationObserver.observe(document.documentElement, { childList: true, subtree: true });
  }

  globalThis.document?.addEventListener?.('pointerdown', onDocPointerDown, true);
  globalThis.document?.addEventListener?.('keydown', onDocKeyDown, true);
  globalThis.document?.addEventListener?.('input', onDocInput, true);
  globalThis.document?.addEventListener?.('compositionstart', onDocCompositionStart, true);
  globalThis.document?.addEventListener?.('compositionend', onDocCompositionEnd, true);
  globalThis.window?.addEventListener?.('popstate', scheduleSync);

  const heartbeatTimer = setInterval(() => {
    if (!disposed) syncDom();
  }, 1500);

  function applyHostSnapshot(snap) {
    if (!snap || typeof snap !== 'object' || disposed) return;
    if (snap.settings && typeof snap.settings === 'object') settings = { ...settings, ...snap.settings };
    if (typeof snap.effectiveLanguage === 'string' && snap.effectiveLanguage) effectiveLanguage = snap.effectiveLanguage;
    if (snap.sessions && typeof snap.sessions === 'object') hydrateSessions(snap.sessions);
    if (snap.predictions && typeof snap.predictions === 'object') hydratePredictions(snap.predictions);
    if (snap.updateCheck !== undefined) updateCheck = snap.updateCheck;
    if (snap.updateState && typeof snap.updateState === 'object') updateState = snap.updateState;
    pluginPageCardSig = '';
    syncDom();
    renderPopoverContent();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearInterval(heartbeatTimer);
    ensureTickTimer(false);
    stopUpdatePolling();
    abortAllPredictions();
    closePopover();
    hideTooltip();
    try { mutationObserver?.disconnect?.(); } catch {}
    try { storeUnsubscribe?.(); } catch {}
    globalThis.document?.removeEventListener?.('pointerdown', onDocPointerDown, true);
    globalThis.document?.removeEventListener?.('keydown', onDocKeyDown, true);
    globalThis.document?.removeEventListener?.('input', onDocInput, true);
    globalThis.document?.removeEventListener?.('compositionstart', onDocCompositionStart, true);
    globalThis.document?.removeEventListener?.('compositionend', onDocCompositionEnd, true);
    globalThis.window?.removeEventListener?.('popstate', scheduleSync);
    globalThis.__agyPersistentSendHandler = null;
    globalThis.__agyPersistentStartCascadeHandler = null;
    globalThis.__agyPersistentOptimisticHandler = null;
    pluginPageCardEl = null;
    pluginPageCardSig = '';
    for (const [, { reject, timer }] of pendingRpc) {
      clearTimeout(timer);
      reject(new Error('Disposed'));
    }
    pendingRpc.clear();
    if (typeof document !== 'undefined') {
      for (const node of document.querySelectorAll('[data-agy-persistent-root]')) {
        node.remove();
      }
      for (const node of document.querySelectorAll('[data-agy-prediction-active]')) {
        node.removeAttribute('data-agy-prediction-active');
      }
      document.getElementById('agy-persistent-styles')?.remove();
    }
    activeCards.clear();
  }

  globalThis.__agyPersistent = {
    version,
    bundleHash,
    get healthy() { return !disposed; },
    sync: syncDom,
    dispose,
    onHostPush: applyHostSnapshot,
    isPersistentActive,
    setPersistentMode,
    getDraftPersistentMode: () => draftPersistentMode,
    formatElapsed,
    getPredictionState(cid) {
      const clean = cleanConversationId(cid);
      for (const card of activeCards) {
        const rec = predictionMountsByCard.get(card);
        if (rec && (!clean || rec.cid === clean)) {
          return {
            visible: Boolean(rec.text && rec.ghost.isConnected),
            text: rec.text || '',
            turnKey: rec.turnKey || '',
            inFlight: clean ? activePredictionJobs.has(clean) : activePredictionJobs.size > 0
          };
        }
      }
      return {
        visible: false,
        text: '',
        turnKey: '',
        inFlight: clean ? activePredictionJobs.has(clean) : activePredictionJobs.size > 0
      };
    },
    getElapsedState(cid) {
      const clean = cleanConversationId(cid);
      if (!clean) return { active: draftPersistentMode, working: false, turnStartedAt: 0, text: '' };
      let card = null;
      if (typeof document !== 'undefined') {
        for (const c of activeCards) {
          const m = c.querySelector?.('[data-testid="model-selector-trigger"]');
          if (composerConversationId(m, c) === clean) { card = c; break; }
        }
      }
      const active = isPersistentActive(clean);
      const exec = active ? inspectConversationExecution(clean, card) : { working: false, turnStartedAt: 0 };
      const elapsedMs = exec.working && exec.turnStartedAt > 0 ? Math.max(0, Date.now() - exec.turnStartedAt) : 0;
      return {
        active,
        working: exec.working,
        turnStartedAt: exec.turnStartedAt,
        elapsedMs,
        text: exec.working ? formatElapsed(elapsedMs) : ''
      };
    }
  };

  syncDom();
  void rpc('init', {
    navigatorLanguage: globalThis.navigator?.language || ''
  }).then(snap => {
    initHydrated = true;
    applyHostSnapshot(snap);
  }).catch(() => {
    initHydrated = true;
    scheduleSync();
  });
})();
