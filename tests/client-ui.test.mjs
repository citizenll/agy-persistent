import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const CLIENT_UI_SOURCE = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'client-ui.js'),
  'utf8'
);

class FakeElement {
  constructor(tagName = 'div', ownerDocument = null) {
    this.tagName = String(tagName).toUpperCase();
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.childNodes = [];
    this.attributes = new Map();
    this.dataset = {};
    this.style = {};
    this.className = '';
    this.id = '';
    this.disabled = false;
    this.hidden = false;
    this._textContent = '';
    this.listeners = new Map();
  }

  get parentElement() {
    return this.parentNode;
  }

  get firstChild() {
    return this.childNodes[0] || null;
  }

  get nextSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] || null) : null;
  }

  get previousElementSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? this.parentNode.childNodes[idx - 1] : null;
  }

  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur === this.ownerDocument?.documentElement) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  get textContent() {
    if (this.childNodes.length === 0) return this._textContent;
    return this.childNodes.map(c => c.textContent).join('');
  }

  set textContent(val) {
    this.childNodes = [];
    this._textContent = String(val ?? '');
  }

  setAttribute(name, value) {
    const str = String(value);
    this.attributes.set(name, str);
    if (name === 'id') this.id = str;
    if (name === 'class') this.className = str;
    if (name.startsWith('data-')) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      this.dataset[camel] = str;
    }
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  removeAttribute(name) {
    this.attributes.delete(name);
    if (name.startsWith('data-')) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      delete this.dataset[camel];
    }
  }

  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  append(...nodes) {
    for (const n of nodes) this.appendChild(n);
  }

  insertBefore(node, refNode) {
    if (!refNode) return this.appendChild(node);
    const idx = this.childNodes.indexOf(refNode);
    if (idx < 0) return this.appendChild(node);
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    this.childNodes.splice(idx, 0, node);
    return node;
  }

  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  contains(other) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  matches(selector) {
    return selector.split(',').map(s => s.trim()).filter(Boolean).some(part => matchSingleSelector(this, part));
  }

  closest(selector) {
    let cur = this;
    while (cur) {
      if (cur.matches?.(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  querySelectorAll(selector) {
    const out = [];
    const visit = node => {
      for (const child of node.childNodes) {
        if (child.matches?.(selector)) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  getBoundingClientRect() {
    return { left: 600, top: 500, right: 628, bottom: 528, width: 28, height: 28 };
  }

  addEventListener(type, fn) {
    const list = this.listeners.get(type) || [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  removeEventListener(type, fn) {
    const list = this.listeners.get(type) || [];
    this.listeners.set(type, list.filter(item => item !== fn));
  }

  dispatchEvent(type, extra = {}) {
    const event = {
      type,
      target: this,
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.propagationStopped = true; },
      ...extra
    };
    for (const fn of this.listeners.get(type) || []) fn(event);
    return event;
  }
}

function matchSingleSelector(el, sel) {
  if (sel.startsWith('.')) {
    const cls = sel.slice(1);
    return String(el.className || '').split(/\s+/).includes(cls);
  }
  if (sel.startsWith('#')) return el.id === sel.slice(1);
  // Support tag[attr="val"] or [attr="val"] or [attr*="val" i] or bare [attr]
  const tagMatch = sel.match(/^([a-zA-Z0-9_-]+)?(\[.+\])$/);
  if (tagMatch) {
    if (tagMatch[1] && el.tagName !== tagMatch[1].toUpperCase()) return false;
    const attrExprs = [...tagMatch[2].matchAll(/\[([a-zA-Z0-9_:-]+)(?:([*^$]?=)"([^"]*)"(?:\s+i)?)?\]/g)];
    if (!attrExprs.length) return false;
    return attrExprs.every(m => {
      const attrName = m[1];
      const op = m[2];
      const expected = m[3];
      const actual = el.getAttribute(attrName);
      if (actual === null) return false;
      if (!op) return true;
      const caseInsensitive = /\s+i\]$/.test(m[0]);
      const a = caseInsensitive ? actual.toLowerCase() : actual;
      const b = caseInsensitive ? expected.toLowerCase() : expected;
      if (op === '=') return a === b;
      if (op === '*=') return a.includes(b);
      return false;
    });
  }
  return el.tagName === sel.toUpperCase();
}

function createHarness({ cid = 'conv-123', initialSummary = null, pathname = '/c/conv-123', beforeBoot = null } = {}) {
  const doc = {
    documentElement: null,
    head: null,
    body: null,
    listeners: new Map(),
    createElement(tag) { return new FakeElement(tag, doc); },
    createElementNS(_ns, tag) { return new FakeElement(tag, doc); },
    getElementById(id) { return doc.documentElement.querySelector(`#${id}`); },
    querySelector(sel) { return doc.documentElement.querySelector(sel); },
    querySelectorAll(sel) { return doc.documentElement.querySelectorAll(sel); },
    addEventListener(type, fn) {
      const list = doc.listeners.get(type) || [];
      list.push(fn);
      doc.listeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = doc.listeners.get(type) || [];
      doc.listeners.set(type, list.filter(item => item !== fn));
    }
  };
  doc.documentElement = new FakeElement('html', doc);
  doc.head = new FakeElement('head', doc);
  doc.body = new FakeElement('body', doc);
  doc.documentElement.append(doc.head, doc.body);

  // Composer DOM: agentInputBox (transparent) -> surfaceComposer (bg-card-border tray) -> .surface-composer-card
  const parentCol = doc.createElement('div');
  parentCol.setAttribute('data-testid', 'agent-input-box');
  parentCol._computedDisplay = 'flex';
  parentCol._computedFlexDir = 'column';

  const surfaceComposer = doc.createElement('div');
  surfaceComposer.className = 'surface-composer';
  surfaceComposer._computedDisplay = 'flex';
  surfaceComposer._computedFlexDir = 'column';

  const card = doc.createElement('div');
  card.className = 'surface-composer-card';
  const toolbar = doc.createElement('div');
  toolbar._computedDisplay = 'flex';
  toolbar._computedFlexDir = 'row';

  const modelBtn = doc.createElement('button');
  modelBtn.setAttribute('data-testid', 'model-selector-trigger');
  modelBtn.textContent = 'Gemini';

  const rightGroup = doc.createElement('div');
  rightGroup._computedDisplay = 'flex';
  rightGroup._computedFlexDir = 'row';
  const fastBtn = doc.createElement('button');
  fastBtn.setAttribute('data-testid', 'execution-policy-trigger');
  fastBtn.textContent = '极速';
  const micBtn = doc.createElement('button');
  micBtn.setAttribute('data-testid', 'voice-trigger');

  rightGroup.append(fastBtn, micBtn);
  toolbar.append(modelBtn, rightGroup);
  card.appendChild(toolbar);
  surfaceComposer.appendChild(card);
  parentCol.appendChild(surfaceComposer);
  doc.body.appendChild(parentCol);

  const sentPayloads = [];
  const service = {
    forkConversation() {},
    async sendUserCascadeMessage(payload) {
      sentPayloads.push(payload);
      return { ok: true };
    }
  };

  let storeState = {
    trajectorySummaries: {
      summaries: initialSummary && cid ? { [cid]: initialSummary } : {}
    }
  };
  const storeSubs = new Set();
  const store = {
    getState: () => storeState,
    dispatch() {},
    subscribe(fn) {
      storeSubs.add(fn);
      return () => storeSubs.delete(fn);
    }
  };

  // Attach React Fiber chain on modelBtn -> service provider -> store provider -> conversationId prop
  const rootProviderFiber = { tag: 10, memoizedProps: { value: service }, return: null, child: null };
  const storeProviderFiber = { tag: 10, memoizedProps: { value: { store } }, return: rootProviderFiber, child: null };
  const convFiber = { tag: 0, memoizedProps: cid ? { conversationId: cid } : {}, return: storeProviderFiber, child: null, memoizedState: null };
  rootProviderFiber.child = storeProviderFiber;
  storeProviderFiber.child = convFiber;
  modelBtn.__reactFiber$test = convFiber;
  card.__reactFiber$test = convFiber;

  const rpcCalls = [];
  let rpcResponder = (method, params) => {
    if (method === 'init') {
      return {
        version: '1.0.0',
        settings: { enabled: true, showElapsedPill: true, autoCheckUpdates: true, autoInstallUpdates: true, language: 'zh-CN' },
        effectiveLanguage: 'zh-CN',
        sessions: {},
        updateCheck: null,
        updateState: { status: 'idle' }
      };
    }
    if (method === 'persistent.set') {
      return { ok: true, conversationId: params.conversationId, enabled: params.enabled, session: { enabled: params.enabled, activeTurnStartedAt: params.activeTurnStartedAt || 0 } };
    }
    if (method === 'persistent.turnInfo') {
      return { ok: true, conversationId: params.conversationId, activeTurnStartedAt: 0 };
    }
    return { ok: true };
  };

  const timers = new Set();
  const sandbox = {
    globalThis: null,
    window: { innerWidth: 1280, innerHeight: 800, addEventListener() {}, removeEventListener() {} },
    document: doc,
    navigator: { language: 'zh-CN' },
    location: { pathname },
    innerWidth: 1280,
    innerHeight: 800,
    __agyPersistentVersion: '1.0.0',
    __agyPersistentBundleHash: '0123456789abcdef',
    getComputedStyle(el) {
      return {
        display: el?._computedDisplay || 'block',
        flexDirection: el?._computedFlexDir || '',
        backgroundColor: 'transparent',
        position: el?.style?.position || 'static'
      };
    },
    setTimeout(fn, ms) {
      const h = setTimeout(fn, ms);
      timers.add(h);
      return h;
    },
    clearTimeout(h) {
      timers.delete(h);
      clearTimeout(h);
    },
    setInterval(fn, ms) {
      const h = setInterval(fn, ms);
      timers.add(h);
      return h;
    },
    clearInterval(h) {
      timers.delete(h);
      clearInterval(h);
    },
    __agyPersistentHost(rawJson) {
      const req = JSON.parse(rawJson);
      rpcCalls.push(req);
      Promise.resolve().then(() => rpcResponder(req.method, req.params)).then(
        val => sandbox.__agyPersistentDeliver?.(req.id, true, val),
        err => sandbox.__agyPersistentDeliver?.(req.id, false, { error: err?.message || String(err) })
      );
    }
  };
  sandbox.globalThis = sandbox;
  if (typeof beforeBoot === 'function') {
    beforeBoot({ sandbox, doc, service, store, rootProviderFiber, storeProviderFiber, convFiber, modelBtn, card });
  }
  vm.createContext(sandbox);
  vm.runInContext(CLIENT_UI_SOURCE, sandbox);

  return {
    sandbox,
    doc,
    parentCol,
    surfaceComposer,
    card,
    rightGroup,
    fastBtn,
    modelBtn,
    service,
    store,
    convFiber,
    sentPayloads,
    rpcCalls,
    setRpcResponder(fn) { rpcResponder = fn; },
    setStoreState(nextState) {
      storeState = nextState;
      for (const fn of storeSubs) fn();
      sandbox.__agyPersistent.sync();
    },
    setStoreSummary(targetCid, nextSummary) {
      storeState = {
        trajectorySummaries: {
          summaries: { ...storeState.trajectorySummaries.summaries, [targetCid]: nextSummary }
        }
      };
      for (const fn of storeSubs) fn();
      sandbox.__agyPersistent.sync();
    },
    cleanup() {
      try { sandbox.__agyPersistent?.dispose?.(); } catch {}
      for (const h of timers) { clearTimeout(h); clearInterval(h); }
      timers.clear();
    }
  };
}

test('mounts bottom ∞ toggle left of 极速 and renders top `[ ∞ 处理中 1小时 40分钟 18秒 ]` pill above composer & Powertools git bar', async () => {
  const oneHour40m18sAgo = Date.now() - (1 * 3600 + 40 * 60 + 18) * 1000;
  const h = createHarness({
    cid: 'conv-timer-1',
    initialSummary: { status: 2 } // RUNNING
  });
  try {
    // Also simulate Powertools composer-git bar sitting inside surfaceComposer (above card)
    const ptGitBar = h.doc.createElement('div');
    ptGitBar.setAttribute('data-agy-powertools-root', 'composer-git');
    h.surfaceComposer.insertBefore(ptGitBar, h.card);

    h.setRpcResponder((method, params) => {
      if (method === 'persistent.set') {
        return {
          ok: true,
          conversationId: params.conversationId,
          enabled: params.enabled,
          session: { enabled: true, activeTurnStartedAt: oneHour40m18sAgo }
        };
      }
      if (method === 'persistent.turnInfo') {
        return { ok: true, conversationId: params.conversationId, activeTurnStartedAt: oneHour40m18sAgo };
      }
      return { ok: true };
    });

    await new Promise(r => setTimeout(r, 25));

    // Verify bottom ∞ button is placed immediately before fastBtn (`极速`) inside rightGroup
    const switchBtn = h.doc.querySelector('[data-testid="agy-persistent-switch-btn"]');
    assert.ok(switchBtn, '∞ switch button should be mounted');
    assert.equal(switchBtn.parentElement.parentElement, h.rightGroup);
    assert.equal(switchBtn.parentElement.nextSibling, h.fastBtn);
    assert.equal(switchBtn.getAttribute('data-active'), 'false');

    // Pill must NOT appear before Persistent Mode is turned ON
    assert.equal(h.doc.querySelector('[data-testid="agy-persistent-elapsed-pill"]'), null);

    // Click ∞ button to enable Persistent Mode mid-turn
    switchBtn.dispatchEvent('click');
    await new Promise(r => setTimeout(r, 30));
    h.sandbox.__agyPersistent.sync();

    assert.equal(switchBtn.getAttribute('data-active'), 'true');
    assert.equal(switchBtn.getAttribute('data-running'), 'true');

    // Top elapsed timer pill MUST appear above ptGitBar & card with `处理中` and `1小时 40分钟 18秒`!
    const elapsedRow = h.doc.querySelector('[data-testid="agy-persistent-elapsed-row"]');
    const elapsedPill = h.doc.querySelector('[data-testid="agy-persistent-elapsed-pill"]');
    const statusText = h.doc.querySelector('[data-testid="agy-persistent-elapsed-status"]');
    const timeText = h.doc.querySelector('[data-testid="agy-persistent-elapsed-time"]');

    assert.ok(elapsedRow && elapsedPill, 'Top elapsed pill should be mounted');
    assert.equal(elapsedRow.parentElement, h.parentCol, 'Elapsed pill must mount outside .surface-composer tray');
    assert.equal(elapsedRow.nextSibling, h.surfaceComposer, 'Elapsed pill should sit directly above .surface-composer');
    assert.equal(h.surfaceComposer.contains(elapsedRow), false, 'Must NOT stretch .surface-composer outer tray');
    assert.equal(statusText.textContent, '处理中');
    assert.match(timeText.textContent, /^1小时 40分钟 (?:18|19)秒$/);

    // When conversation finishes (status -> 1 IDLE, after settle grace), pill hides cleanly!
    h.setStoreSummary('conv-timer-1', { status: 1, notFullyIdle: false, latestExecutorTerminationReason: 'NO_TOOL_CALL' });
    await new Promise(r => setTimeout(r, 720));
    h.sandbox.__agyPersistent.sync();
    assert.equal(h.doc.querySelector('[data-testid="agy-persistent-elapsed-pill"]'), null);
  } finally {
    h.cleanup();
  }
});

test('draft new-chat promotion injects <persistent_mode>, preserves Powertools prompt sections, and right-click opens hot-update popover', async () => {
  const h = createHarness({ cid: '', pathname: '/' });
  try {
    await new Promise(r => setTimeout(r, 20));

    // Simulate Powertools wrapping sendUserCascadeMessage on top of or before us
    const orig = h.service.sendUserCascadeMessage;
    h.service.sendUserCascadeMessage = async function (payload, ...args) {
      const existing = payload?.cascadeConfig?.plannerConfig?.promptSectionCustomizationConfig?.appendPromptSections || [];
      const merged = {
        ...payload,
        cascadeConfig: {
          ...payload?.cascadeConfig,
          plannerConfig: {
            promptSectionCustomizationConfig: {
              appendPromptSections: [
                ...existing,
                { title: 'powertools_stage_updates', content: 'stage update rule' }
              ]
            }
          }
        }
      };
      return orig.call(this, merged, ...args);
    };
    h.sandbox.__agyNativeAdapter = { active: true, service: () => h.service };
    h.sandbox.__agyPersistent.sync();

    const switchBtn = h.doc.querySelector('[data-testid="agy-persistent-switch-btn"]');
    switchBtn.dispatchEvent('click');
    assert.equal(h.sandbox.__agyPersistent.getDraftPersistentMode(), true);

    // Send first message on new chat -> promotes draft to 'conv-new-chat' and injects <persistent_mode>
    await h.service.sendUserCascadeMessage({ cascadeId: 'conv-new-chat', items: [] });
    assert.equal(h.sandbox.__agyPersistent.getDraftPersistentMode(), false);
    assert.equal(h.sandbox.__agyPersistent.isPersistentActive('conv-new-chat'), true);
    assert.equal(h.sentPayloads.length, 1);

    const sections = h.sentPayloads[0].cascadeConfig.plannerConfig.promptSectionCustomizationConfig.appendPromptSections;
    const titles = sections.map(s => s.title);
    assert.ok(titles.includes('agy_persistent_mode'), 'agy_persistent_mode prompt section should be injected');
    assert.ok(titles.includes('powertools_stage_updates'), 'Powertools prompt sections must be preserved');

    // Right-click opens hot-update popover
    h.sandbox.__agyPersistent.onHostPush({
      updateCheck: { status: 'available', version: '1.1.0', canInstall: true }
    });
    assert.equal(switchBtn.getAttribute('data-has-update'), 'true');

    switchBtn.dispatchEvent('contextmenu');
    const pop = h.doc.querySelector('[data-testid="agy-persistent-popover"]');
    assert.ok(pop, 'Right-click popover should open');
    const actionBtn = h.doc.querySelector('[data-testid="agy-persistent-update-action"]');
    assert.match(actionBtn.textContent, /1\.1\.0/);

    actionBtn.dispatchEvent('click');
    await new Promise(r => setTimeout(r, 20));
    assert.ok(h.rpcCalls.some(c => c.method === 'updates.install' && c.params?.version === '1.1.0'));
  } finally {
    h.cleanup();
  }
});

test('sending a new turn ignores stale previous-turn userInput timestamp so elapsed pill starts cleanly at 0秒', async () => {
  const h = createHarness({
    cid: 'conv-turn2',
    initialSummary: { status: 1 }
  });
  try {
    await new Promise(r => setTimeout(r, 20));
    // Attach a live agentStateProvider still holding Turn 1's userInput from 2 hours ago
    const twoHoursAgoSec = Math.floor((Date.now() - 2 * 3600 * 1000) / 1000);
    const liveProviderFiber = {
      tag: 10,
      memoizedProps: {
        value: {
          cascadeContext: {
            state: {
              agentStateProvider: {
                getState: () => ({
                  conversationId: 'conv-turn2',
                  status: 2,
                  turns: [{ startStepIndex: 0 }],
                  trajectorySlice: {
                    stepsSlice: { startIndex: 0 },
                    stepsInSlice: [{
                      step: { case: 'userInput' },
                      metadata: { createdAt: { seconds: twoHoursAgoSec, nanos: 0 } }
                    }]
                  }
                })
              }
            }
          }
        }
      },
      return: h.modelBtn.__reactFiber$test.return
    };
    h.modelBtn.__reactFiber$test.return = liveProviderFiber;
    h.card.__reactFiber$test.return = liveProviderFiber;

    // Enable Persistent Mode and send Turn 2 message right now
    h.sandbox.__agyPersistent.setPersistentMode('conv-turn2', true);
    await h.service.sendUserCascadeMessage({ cascadeId: 'conv-turn2', items: [] });
    h.sandbox.__agyPersistent.sync();

    const timeText = h.doc.querySelector('[data-testid="agy-persistent-elapsed-time"]');
    assert.ok(timeText, 'Elapsed pill should render immediately on send');
    assert.match(timeText.textContent, /^[01]秒$/, 'Must start at 0秒 instead of flashing 2小时 from Turn 1');
  } finally {
    h.cleanup();
  }
});

test('hides elapsed pill and upgrades WHEN_IDLE follow-up sends to NEXT_INVOCATION when turn ended with background server still running', async () => {
  const h = createHarness({
    cid: 'conv-bg-server',
    initialSummary: {
      status: 1, // IDLE
      notFullyIdle: true, // Background server or leftover task is keeping notFullyIdle=true
      latestExecutorTerminationReason: 4, // NO_TOOL_CALL in Antigravity 2.43+
      hasRunningSubagents: false
    }
  });
  try {
    await new Promise(r => setTimeout(r, 20));

    // 1. While Stop hook says session is genuinely sleeping on an async wakeup (`waitingOnAsyncWakeup: true`),
    //    the elapsed pill MUST remain visible and mid-sleep WHEN_IDLE (2) queueing MUST be preserved!
    const fiveMinAgo = Date.now() - 5 * 60 * 1000;
    h.sandbox.__agyPersistent.onHostPush({
      sessions: {
        'conv-bg-server': {
          enabled: true,
          startedAt: fiveMinAgo,
          renewedAt: fiveMinAgo,
          activeTurnStartedAt: fiveMinAgo,
          waitingOnAsyncWakeup: true
        }
      }
    });
    h.sandbox.__agyPersistent.sync();
    assert.ok(
      h.doc.querySelector('[data-testid="agy-persistent-elapsed-pill"]'),
      'Pill should stay visible while genuinely sleeping on a subagent/timer wakeup'
    );

    // 2. Once Stop hook marks the turn finished (`activeTurnStartedAt: 0, waitingOnAsyncWakeup: false`)
    //    even though `notFullyIdle: true` stays set due to a running dev server / leftover task:
    await new Promise(r => setTimeout(r, 720));
    h.sandbox.__agyPersistent.onHostPush({
      sessions: {
        'conv-bg-server': {
          enabled: true,
          startedAt: fiveMinAgo,
          renewedAt: fiveMinAgo,
          activeTurnStartedAt: 0,
          waitingOnAsyncWakeup: false
        }
      }
    });
    await new Promise(r => setTimeout(r, 720));
    h.sandbox.__agyPersistent.sync();

    assert.equal(
      h.doc.querySelector('[data-testid="agy-persistent-elapsed-pill"]'),
      null,
      'Elapsed pill must hide cleanly once Stop hook marks turn complete despite running server'
    );

    // 3. Sending a follow-up message ("可以") with default `deliveryStrategy: 2` (WHEN_IDLE)
    //    must automatically upgrade to `deliveryStrategy: 1` (NEXT_INVOCATION) so it does not get trapped in queue!
    await h.service.sendUserCascadeMessage({
      cascadeId: 'conv-bg-server',
      deliveryStrategy: 2,
      items: [{ text: '可以' }]
    });
    assert.equal(h.sentPayloads.length, 1);
    assert.equal(
      h.sentPayloads[0].deliveryStrategy,
      1,
      'Idle conversation with lingering background server/task must upgrade WHEN_IDLE (2) to NEXT_INVOCATION (1)'
    );
  } finally {
    h.cleanup();
  }
});

test('directSend defaults to ON in Persistent Mode (bypassing mid-turn queueing) and can be toggled OFF from the Plugin Detail Page', async () => {
  const h = createHarness({
    cid: 'conv-direct-send',
    initialSummary: { status: 2 } // Actively RUNNING mid-turn
  });
  try {
    // Attach OptimisticTrajectoryProvider to Fiber chain to verify optimistic UI deliveryStrategy too
    const optimisticCalls = [];
    const optProvider = {
      lockQueuedMessageActions() {},
      appendOptimisticUserMessage(params, options) {
        optimisticCalls.push({ params, options });
        return { hold() { return { dispose() {} }; }, dispose() {} };
      }
    };
    const optFiber = { tag: 10, memoizedProps: { value: optProvider }, return: h.modelBtn.__reactFiber$test.return };
    h.modelBtn.__reactFiber$test.return = optFiber;
    h.card.__reactFiber$test.return = optFiber;

    await new Promise(r => setTimeout(r, 20));
    h.sandbox.__agyPersistent.sync();

    // 1. When Persistent Mode is OFF, mid-turn sends keep native WHEN_IDLE (2)
    optProvider.appendOptimisticUserMessage({ cascadeId: 'conv-direct-send', deliveryStrategy: 2 }, {});
    await h.service.sendUserCascadeMessage({ cascadeId: 'conv-direct-send', deliveryStrategy: 2, items: [{ text: 'normal' }] });
    assert.equal(optimisticCalls.at(-1).params.deliveryStrategy, 2);
    assert.equal(h.sentPayloads.at(-1).deliveryStrategy, 2);

    // 2. Turn Persistent Mode ON -> mid-turn sends now default to NEXT_INVOCATION (1) with zero queueing!
    const switchBtn = h.doc.querySelector('[data-testid="agy-persistent-switch-btn"]');
    switchBtn.dispatchEvent('click');
    await new Promise(r => setTimeout(r, 20));

    optProvider.appendOptimisticUserMessage({ cascadeId: 'conv-direct-send', deliveryStrategy: 2 }, {});
    await h.service.sendUserCascadeMessage({ cascadeId: 'conv-direct-send', deliveryStrategy: 2, items: [{ text: 'direct' }] });
    assert.equal(optimisticCalls.at(-1).params.deliveryStrategy, 1, 'Optimistic UI must use NEXT_INVOCATION (1) so QueuedMessagesCard never renders');
    assert.equal(h.sentPayloads.at(-1).deliveryStrategy, 1, 'Backend RPC must use NEXT_INVOCATION (1) for immediate delivery');

    // 3. Simulate navigating to Antigravity Plugin Detail Page (`/customizations/plugins/agy-persistent`)
    const overviewCol = h.doc.createElement('div');
    const readmeSec = h.doc.createElement('section');
    readmeSec.__reactFiber$test = { tag: 0, memoizedProps: { plugin: { name: 'agy-persistent' } }, return: null };
    overviewCol.appendChild(readmeSec);
    h.doc.body.appendChild(overviewCol);
    h.sandbox.__agyPersistent.sync();

    const settingsCard = h.doc.querySelector('[data-testid="agy-persistent-plugin-settings"]');
    assert.ok(settingsCard, 'Plugin settings card must mount on Agy Persistent plugin detail page');
    assert.equal(settingsCard.nextSibling, readmeSec, 'Settings card should sit directly above README section');

    const pageDirectToggle = h.doc.querySelector('[data-testid="agy-persistent-page-toggle-directsend"]');
    assert.ok(pageDirectToggle);
    assert.equal(pageDirectToggle.getAttribute('aria-checked'), 'true');

    // 4. Toggle directSend OFF on the Plugin Detail Page -> persists setting and restores mid-turn queueing (2)
    pageDirectToggle.dispatchEvent('click');
    await new Promise(r => setTimeout(r, 20));

    const updatedPageToggle = h.doc.querySelector('[data-testid="agy-persistent-page-toggle-directsend"]');
    assert.equal(updatedPageToggle.getAttribute('aria-checked'), 'false');
    assert.ok(h.rpcCalls.some(c => c.method === 'settings.set' && c.params?.patch?.directSend === false));

    optProvider.appendOptimisticUserMessage({ cascadeId: 'conv-direct-send', deliveryStrategy: 2 }, {});
    await h.service.sendUserCascadeMessage({ cascadeId: 'conv-direct-send', deliveryStrategy: 2, items: [{ text: 'queued-again' }] });
    assert.equal(optimisticCalls.at(-1).params.deliveryStrategy, 2, 'Toggling directSend OFF restores mid-turn queueing');
    assert.equal(h.sentPayloads.at(-1).deliveryStrategy, 2, 'Toggling directSend OFF preserves WHEN_IDLE (2) while turn is actively running');
  } finally {
    h.cleanup();
  }
});

test('survives agy-powertools booting first and repeatedly reassigning sendUserCascadeMessage, plus pre-mounted React oa useMemo closures', async () => {
  const optimisticCalls = [];
  let powertoolsWrappedSend = null;
  let preMountedOa = null;

  const h = createHarness({
    cid: 'conv-powertools-first',
    initialSummary: { status: 2 }, // Actively RUNNING mid-turn (e.g. `∞ 处理中 4秒`)
    beforeBoot({ sandbox, service, storeProviderFiber, convFiber, modelBtn, card }) {
      // 1. OptimisticTrajectoryProvider mounted BEFORE agy-persistent
      const rawAppend = (params, options) => {
        optimisticCalls.push({ params, options });
        return { hold: () => ({ dispose() {} }), dispose() {} };
      };
      const optProvider = {
        lockQueuedMessageActions() {},
        appendOptimisticUserMessage: rawAppend
      };
      const optFiber = { tag: 10, memoizedProps: { value: optProvider }, return: storeProviderFiber, child: convFiber };
      storeProviderFiber.child = optFiber;
      convFiber.return = optFiber;

      // 2. agy-powertools booted BEFORE agy-persistent, capturing originalSend = raw service.sendUserCascadeMessage
      const rawOriginalSend = service.sendUserCascadeMessage;
      powertoolsWrappedSend = function (payload, ...args) {
        const existing = payload?.cascadeConfig?.plannerConfig?.promptSectionCustomizationConfig?.appendPromptSections || [];
        return rawOriginalSend.call(this, {
          ...payload,
          cascadeConfig: {
            ...payload?.cascadeConfig,
            plannerConfig: {
              promptSectionCustomizationConfig: {
                appendPromptSections: [
                  ...existing,
                  { title: 'powertools_stage_updates', content: 'stage update rule' }
                ]
              }
            }
          }
        }, ...args);
      };
      service.sendUserCascadeMessage = powertoolsWrappedSend;
      sandbox.__agyNativeAdapter = { active: true, service: () => service };

      // 3. React U_ component ALREADY mounted and memoized `oa = useMemo(..., [..., T, B, ...])` BEFORE agy-persistent booted!
      const capturedT = optProvider.appendOptimisticUserMessage;
      const capturedB = service.sendUserCascadeMessage;
      preMountedOa = {
        appendOptimisticUserMessage: capturedT,
        async sendMessage({ isQueueReorder, ...ya }) {
          return capturedB({ ...ya });
        }
      };
      convFiber.memoizedState = {
        memoizedState: [preMountedOa, [capturedT, capturedB]],
        next: null
      };
      modelBtn.__reactFiber$test = convFiber;
      card.__reactFiber$test = convFiber;
    }
  });

  try {
    await new Promise(r => setTimeout(r, 20));

    // Turn Persistent Mode ON
    h.sandbox.__agyPersistent.setPersistentMode('conv-powertools-first', true);

    // Simulate agy-powertools running `ensureRequestHook()` -> `sendService.sendUserCascadeMessage = wrappedSend` AFTER us!
    h.service.sendUserCascadeMessage = powertoolsWrappedSend;
    h.service.sendUserCascadeMessage = powertoolsWrappedSend;

    // Case A: Sending directly via `service.sendUserCascadeMessage` (newly rendered component)
    await h.service.sendUserCascadeMessage({
      cascadeId: 'conv-powertools-first',
      clientMessageId: 'msg-direct-svc',
      deliveryStrategy: 2,
      items: [{ text: '树' }]
    });
    assert.equal(h.sentPayloads.at(-1).deliveryStrategy, 1, 'service.sendUserCascadeMessage must never be clobbered by powertools wrappedSend reassignment');
    const svcTitles = h.sentPayloads.at(-1).cascadeConfig.plannerConfig.promptSectionCustomizationConfig.appendPromptSections.map(s => s.title);
    assert.ok(svcTitles.includes('agy_persistent_mode'));
    assert.ok(svcTitles.includes('powertools_stage_updates'));

    // Case B: Sending via PRE-MOUNTED React `oa` closure (simulating `qid` with `initialPlacement: "queued"` during mid-init / followUpQueue wait)
    preMountedOa.appendOptimisticUserMessage(
      { cascadeId: 'conv-powertools-first', clientMessageId: 'msg-premounted-oa', deliveryStrategy: 2 },
      { initialPlacement: 'queued' }
    );
    await preMountedOa.sendMessage({
      cascadeId: 'conv-powertools-first',
      clientMessageId: 'msg-premounted-oa',
      deliveryStrategy: 2,
      items: [{ text: '树-oa' }]
    });

    assert.equal(optimisticCalls.at(-1).params.deliveryStrategy, 1, 'Pre-mounted oa.appendOptimisticUserMessage must upgrade deliveryStrategy to NEXT_INVOCATION (1)');
    assert.equal(optimisticCalls.at(-1).options.initialPlacement, undefined, 'Non-reorder initialPlacement:"queued" must be cleared so QueuedMessagesCard never flashes');
    assert.equal(h.sentPayloads.at(-1).deliveryStrategy, 1, 'Pre-mounted oa.sendMessage must upgrade deliveryStrategy to NEXT_INVOCATION (1)');
    const oaTitles = h.sentPayloads.at(-1).cascadeConfig.plannerConfig.promptSectionCustomizationConfig.appendPromptSections.map(s => s.title);
    assert.ok(oaTitles.includes('agy_persistent_mode'));
    assert.ok(oaTitles.includes('powertools_stage_updates'));

    const markTurnCalls = h.rpcCalls.filter(c => c.method === 'persistent.markTurnStart');
    assert.equal(markTurnCalls.length, 2, 'Each message must emit persistent.markTurnStart once without duplicate double-firing');

    // Case C: Genuine drag-to-reorder of existing queued items (`isQueueReorder: true`, `cascadeConfig` preserved) must NOT be promoted to NEXT_INVOCATION
    preMountedOa.appendOptimisticUserMessage(
      { cascadeId: 'conv-powertools-first', clientMessageId: 'msg-reorder', deliveryStrategy: 2, cascadeConfig: {} },
      { initialPlacement: 'queued' }
    );
    await preMountedOa.sendMessage({
      cascadeId: 'conv-powertools-first',
      clientMessageId: 'msg-reorder',
      isQueueReorder: true,
      deliveryStrategy: 2,
      items: [{ text: 'reorder' }]
    });
    assert.equal(optimisticCalls.at(-1).params.deliveryStrategy, 2);
    assert.equal(optimisticCalls.at(-1).options.initialPlacement, 'queued');
    assert.equal(h.sentPayloads.at(-1).deliveryStrategy, 2);
  } finally {
    h.cleanup();
  }
});

test('preserves draftPersistentMode across optimistic new-chat route & Redux sync before sendUserCascadeMessage runs', async () => {
  const h = createHarness({
    cid: '',
    pathname: '/'
  });
  try {
    await new Promise(r => setTimeout(r, 20));
    const switchBtn = h.doc.querySelector('[data-testid="agy-persistent-switch-btn"]');
    switchBtn.dispatchEvent('click');
    assert.equal(h.sandbox.__agyPersistent.getDraftPersistentMode(), true);

    // Simulate Antigravity `pid`: `createOptimisticConversation` updates route & Redux `pendingWorking` and triggers `syncDom`
    // WHILE `await startConversation` is still in flight (BEFORE `sendUserCascadeMessage` runs!)
    const newCid = 'conv-brand-new-999';
    h.sandbox.location.pathname = `/c/${newCid}`;
    h.convFiber.memoizedProps = { conversationId: newCid };
    h.setStoreState({
      trajectorySummaries: {
        pendingWorking: { [newCid]: true },
        summaries: {}
      }
    });

    // Now `sendUserCascadeMessage` runs after `startConversation` resolves:
    await h.service.sendUserCascadeMessage({
      cascadeId: newCid,
      deliveryStrategy: 2,
      items: [{ text: 'first prompt' }]
    });

    assert.equal(h.sandbox.__agyPersistent.isPersistentActive(newCid), true, 'New conversation must inherit draftPersistentMode without syncDom wiping it');
    assert.equal(h.sentPayloads.at(-1).deliveryStrategy, 1);
    const titles = h.sentPayloads.at(-1).cascadeConfig.plannerConfig.promptSectionCustomizationConfig.appendPromptSections.map(s => s.title);
    assert.ok(titles.includes('agy_persistent_mode'));
  } finally {
    h.cleanup();
  }
});

test('idle conversation fetches Gemini Helium (Low) hidden prediction, renders ghost + Tab badge, inserts via Lexical on Tab, and cleans up temp trajectory', async () => {
  const startedCascades = [];
  const deletedCascades = [];
  const insertedTexts = [];

  const h = createHarness({
    cid: 'conv-predict-1',
    initialSummary: { status: 1, stepCount: 12 } // IDLE completed turn
  });

  try {
    // Mount Lexical contenteditable + native [data-lexical-placeholder="true"] inside composer card
    const editorWrap = h.doc.createElement('div');
    const ce = h.doc.createElement('div');
    ce.setAttribute('contenteditable', 'true');
    const insertCmd = { type: 'CONTROLLED_TEXT_INSERTION_COMMAND' };
    ce.__lexicalTextContent = '';
    ce.__lexicalEditor = {
      _commands: new Map([[insertCmd, true]]),
      isComposing: () => false,
      focus(cb) { if (typeof cb === 'function') cb(); },
      dispatchCommand(cmd, payload) {
        if (cmd === insertCmd) {
          insertedTexts.push(payload);
          ce.__lexicalTextContent = payload;
          ce.textContent = payload;
        }
      }
    };
    const nativePlaceholder = h.doc.createElement('p');
    nativePlaceholder.setAttribute('data-lexical-placeholder', 'true');
    nativePlaceholder.textContent = '随时提问，@ 可提及，/ 可执行操作';
    editorWrap.append(ce, nativePlaceholder);
    h.card.insertBefore(editorWrap, h.card.firstChild);

    // Wire hidden trajectoryType:23 + listAvailableModels + createAgentStateProviderForConvo + deleteCascadeTrajectory
    h.service.listAvailableModels = async () => ({
      models: [
        { model: 1532, modelId: 'gemini-4-neon-high', displayName: 'Gemini Neon (High)' },
        { model: 1558, modelId: 'gemini-helium-low', displayName: 'Gemini Helium (Low)' }
      ]
    });
    h.service.startCascade = async payload => {
      startedCascades.push(payload);
      return { ok: true };
    };
    h.service.createAgentStateProviderForConvo = tempId => ({
      getState: () => ({
        conversationId: tempId,
        status: 1,
        trajectorySlice: {
          stepsInSlice: [
            {
              step: {
                case: 'plannerResponse',
                value: { response: '{"suggestion": "运行完整测试并发布 v1.1.0"}' }
              }
            }
          ]
        }
      }),
      onDidChange: () => ({ dispose() {} }),
      dispose() {}
    });
    h.service.deleteCascadeTrajectory = async tempId => {
      deletedCascades.push(tempId);
      return { ok: true };
    };

    const prevResponder = h.setRpcResponder;
    prevResponder((method, params) => {
      if (method === 'prediction.context') {
        return {
          ok: true,
          eligible: true,
          conversationId: params.conversationId,
          lastStepIndex: 12,
          lastUserText: '加进现在的 agy-persistent 插件里',
          prompt: 'Predict JSON {"suggestion": string | null}'
        };
      }
      return {
        version: '1.1.4',
        settings: { enabled: true, directSend: true, promptPrediction: false, showElapsedPill: true, language: 'zh-CN' },
        effectiveLanguage: 'zh-CN',
        sessions: {},
        updateCheck: null,
        updateState: { status: 'idle' }
      };
    });

    // 0. By default (`promptPrediction: false`), ZERO Helium calls run on idle chats and the toggle is unchecked
    h.sandbox.__agyPersistent.sync();
    await new Promise(r => setTimeout(r, 480));
    assert.equal(startedCascades.length, 0, 'Must NOT call Helium while promptPrediction is off by default');
    const switchBtn = h.doc.querySelector('[data-testid="agy-persistent-switch-btn"]');
    switchBtn.dispatchEvent('contextmenu');
    let predToggle = h.doc.querySelector('[data-testid="agy-persistent-toggle-prediction"]');
    assert.ok(predToggle, 'Right-click popover must include Prompt Prediction toggle');
    assert.equal(predToggle.getAttribute('aria-checked'), 'false', 'Prompt Prediction toggle must default to false');

    // User explicitly opts in by clicking the Prompt Prediction toggle
    predToggle.dispatchEvent('click');
    await new Promise(r => setTimeout(r, 20));
    assert.ok(h.rpcCalls.some(c => c.method === 'settings.set' && c.params?.patch?.promptPrediction === true));
    // Close popover before testing Escape key on ghost text!
    for (const fn of h.doc.listeners.get('keydown') || []) {
      fn({ key: 'Escape' });
    }

    h.sandbox.__agyPersistent.sync();
    // Wait past 380ms idle settle debounce + microtasks
    await new Promise(r => setTimeout(r, 520));
    h.sandbox.__agyPersistent.sync();

    // 1. Verify hidden utility trajectory used trajectoryType 23 & Gemini Helium (Low) (1558) with tool calling disabled, and cleaned up!
    assert.equal(startedCascades.length, 1);
    assert.equal(startedCascades[0].trajectoryType, 23);
    const tempId = startedCascades[0].cascadeId;
    assert.deepEqual(deletedCascades, [tempId], 'Temporary utility trajectory must be deleted immediately');
    const predSend = h.sentPayloads.find(p => p.cascadeId === tempId);
    assert.ok(predSend, 'Prediction request should be sent on temp utility trajectory');
    assert.equal(predSend.cascadeConfig.plannerConfig.planModel, 1558);
    assert.equal(predSend.cascadeConfig.plannerConfig.toolConfig.forceDisableToolCalling, true);

    // 2. Verify ghost overlay + Tab badge rendered and native placeholder suppressed via data-agy-prediction-active="true"
    const ghost = h.doc.querySelector('[data-testid="agy-persistent-prediction-ghost"]');
    const badge = h.doc.querySelector('[data-testid="agy-persistent-prediction-badge"]');
    assert.ok(ghost, 'Prediction ghost text must mount');
    assert.ok(badge, 'Prediction Tab badge must mount');
    assert.equal(badge.textContent, 'Tab');
    assert.equal(ghost.textContent, '运行完整测试并发布 v1.1.0');
    assert.equal(editorWrap.getAttribute('data-agy-prediction-active'), 'true');
    assert.equal(h.sandbox.__agyPersistent.getPredictionState('conv-predict-1').visible, true);

    // 2b. IME compositionstart hides ghost immediately even before DOM textContent changes, and empty compositionend restores it
    for (const fn of h.doc.listeners.get('compositionstart') || []) {
      fn({ target: ce });
    }
    assert.equal(h.doc.querySelector('[data-testid="agy-persistent-prediction-ghost"]'), null);
    h.sandbox.__agyPersistent.sync();
    assert.equal(h.doc.querySelector('[data-testid="agy-persistent-prediction-ghost"]'), null, 'Must remain hidden throughout IME composition');
    for (const fn of h.doc.listeners.get('compositionend') || []) {
      fn({ target: ce });
    }
    await new Promise(r => setTimeout(r, 30));
    assert.ok(h.doc.querySelector('[data-testid="agy-persistent-prediction-ghost"]'), 'Canceling IME composition with empty input restores cached ghost');

    // 3. Press Tab on focused contenteditable -> inserts suggestion via Lexical CONTROLLED_TEXT_INSERTION_COMMAND and clears ghost!
    let tabPrevented = false;
    for (const fn of h.doc.listeners.get('keydown') || []) {
      fn({
        key: 'Tab',
        target: ce,
        shiftKey: false,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        isComposing: false,
        preventDefault() { tabPrevented = true; },
        stopPropagation() {}
      });
    }
    assert.equal(tabPrevented, true, 'Tab keydown must be intercepted when accepting ghost suggestion');
    assert.deepEqual(insertedTexts, ['运行完整测试并发布 v1.1.0']);
    assert.equal(h.doc.querySelector('[data-testid="agy-persistent-prediction-ghost"]'), null);
    assert.equal(editorWrap.getAttribute('data-agy-prediction-active'), null);

    // 4. Even if user clears input on the same turn, accepted suggestion does NOT naggingly reappear
    ce.__lexicalTextContent = '';
    ce.textContent = '';
    h.sandbox.__agyPersistent.sync();
    assert.equal(h.doc.querySelector('[data-testid="agy-persistent-prediction-ghost"]'), null);

    // 5. Switching away from an idle conversation before debounce completes aborts its pending Helium fetch (zero wasted quota)
    h.setStoreState({
      trajectorySummaries: {
        summaries: {
          'conv-fast-a': { status: 1, stepCount: 5 },
          'conv-fast-b': { status: 1, stepCount: 9 }
        }
      }
    });
    const cascadesBeforeSwitch = startedCascades.length;
    h.sandbox.location.pathname = '/c/conv-fast-a';
    h.convFiber.memoizedProps = { conversationId: 'conv-fast-a' };
    h.sandbox.__agyPersistent.sync();
    // 100ms later (before 380ms debounce expires), user clicks conv-fast-b in sidebar
    await new Promise(r => setTimeout(r, 100));
    h.sandbox.location.pathname = '/c/conv-fast-b';
    h.convFiber.memoizedProps = { conversationId: 'conv-fast-b' };
    h.sandbox.__agyPersistent.sync();
    await new Promise(r => setTimeout(r, 520));
    // Only conv-fast-b should have triggered a Helium prediction call (1 call, not 2!)
    assert.equal(startedCascades.length - cascadesBeforeSwitch, 1, 'Skipped conversation must be aborted on tab switch without calling Helium');

    // 6. Switching back and forth repeatedly between already-predicted conversations (even when liveState.totalStepsLength != summary.stepCount)
    // hits the per-conversation cache synchronously with ZERO repeat Helium calls, and persists to host via prediction.save
    const savedOnDisk = {};
    for (const c of h.rpcCalls) {
      if (c.method === 'prediction.save' && c.params?.conversationId && c.params?.entry) {
        savedOnDisk[c.params.conversationId] = c.params.entry;
      }
    }
    assert.ok(savedOnDisk['conv-fast-b']?.text, 'Generated prediction for conv-fast-b must be persisted via prediction.save');

    // Prepare conv-switch-1 (summary.stepCount=35, while liveState later hydrates totalStepsLength=37!) and conv-switch-2
    let liveConvoId = '';
    let liveTotalSteps = 0;
    const liveContextFiber = {
      tag: 10,
      memoizedProps: {
        value: {
          cascadeContext: {
            state: {
              agentStateProvider: {
                getState: () => (liveConvoId ? {
                  conversationId: liveConvoId,
                  status: 1,
                  trajectorySlice: { totalStepsLength: liveTotalSteps, stepsInSlice: [] }
                } : null)
              }
            }
          }
        }
      },
      return: h.convFiber.return,
      child: h.convFiber
    };
    h.convFiber.return = liveContextFiber;

    h.setStoreState({
      trajectorySummaries: {
        summaries: {
          // Simulate unvisited summary where lastUserInputStepIndex is initially undefined!
          'conv-switch-1': { status: 1, stepCount: 35 },
          'conv-switch-2': { status: 1, stepCount: 18, lastUserInputStepIndex: 15 },
          'conv-running': { status: 2, stepCount: 100, notFullyIdle: true }
        }
      }
    });

    const beforeRoundtrip = startedCascades.length;
    // Visit conv-switch-1 first time -> generates 1st prediction (while lastUserInputStepIndex is still undefined)
    liveConvoId = '';
    h.sandbox.location.pathname = '/c/conv-switch-1';
    h.convFiber.memoizedProps = { conversationId: 'conv-switch-1' };
    h.sandbox.__agyPersistent.sync();
    await new Promise(r => setTimeout(r, 480));
    h.sandbox.__agyPersistent.sync();
    assert.equal(startedCascades.length - beforeRoundtrip, 1, 'conv-switch-1 generates once');
    assert.equal(h.sandbox.__agyPersistent.getPredictionState('conv-switch-1').visible, true);

    // Now Redux lazily populates lastUserInputStepIndex=31 AND liveState hydrates divergent totalStepsLength=37!
    liveConvoId = 'conv-switch-1';
    liveTotalSteps = 37;
    h.setStoreState({
      trajectorySummaries: {
        summaries: {
          'conv-switch-1': { status: 1, stepCount: 35, lastUserInputStepIndex: 31 },
          'conv-switch-2': { status: 1, stepCount: 18, lastUserInputStepIndex: 15 },
          'conv-running': { status: 2, stepCount: 100, notFullyIdle: true }
        }
      }
    });
    await new Promise(r => setTimeout(r, 480));
    assert.equal(startedCascades.length - beforeRoundtrip, 1, 'Lazy lastUserInputStepIndex & divergent liveState.totalStepsLength must NOT regenerate');

    // Switch to conv-switch-2 -> generates 1st prediction for conv-switch-2
    liveConvoId = '';
    h.sandbox.location.pathname = '/c/conv-switch-2';
    h.convFiber.memoizedProps = { conversationId: 'conv-switch-2' };
    h.sandbox.__agyPersistent.sync();
    await new Promise(r => setTimeout(r, 520));
    h.sandbox.__agyPersistent.sync();
    assert.equal(startedCascades.length - beforeRoundtrip, 2, 'conv-switch-2 generates once');

    // Switch to actively RUNNING conversation (with native Stop button mounted on shared card), then switch back to conv-switch-1
    // while Stop button momentarily lingers on card for 1 transitional frame: MUST NOT wipe conv-switch-1 cache!
    const stopBtn = h.doc.createElement('button');
    stopBtn.setAttribute('aria-label', 'Stop');
    h.rightGroup.appendChild(stopBtn);
    liveConvoId = 'conv-running';
    h.sandbox.location.pathname = '/c/conv-running';
    h.convFiber.memoizedProps = { conversationId: 'conv-running' };
    h.sandbox.__agyPersistent.sync();
    assert.equal(h.sandbox.__agyPersistent.getPredictionState('conv-running').visible, false);

    // Transitional frame: route & fiber switched to conv-switch-1, Stop button still in DOM for 1 frame
    liveConvoId = '';
    h.sandbox.location.pathname = '/c/conv-switch-1';
    h.convFiber.memoizedProps = { conversationId: 'conv-switch-1' };
    h.sandbox.__agyPersistent.sync();
    stopBtn.remove();
    h.sandbox.__agyPersistent.sync();

    // Now switch back and forth 4 times: conv-switch-1 -> conv-switch-2 -> conv-switch-1 -> conv-switch-2
    for (let round = 0; round < 2; round++) {
      liveConvoId = ''; // unhydrated at t=0ms on tab click
      h.sandbox.location.pathname = '/c/conv-switch-1';
      h.convFiber.memoizedProps = { conversationId: 'conv-switch-1' };
      h.sandbox.__agyPersistent.sync();
      // Must be visible IMMEDIATELY at t=0ms from cache without waiting 380ms!
      assert.equal(h.sandbox.__agyPersistent.getPredictionState('conv-switch-1').visible, true, 'Cached prediction renders synchronously on tab switch');
      await new Promise(r => setTimeout(r, 150));
      liveConvoId = 'conv-switch-1';
      liveTotalSteps = 37; // hydrated with divergent totalStepsLength
      h.sandbox.__agyPersistent.sync();
      await new Promise(r => setTimeout(r, 450));

      liveConvoId = 'conv-switch-2';
      liveTotalSteps = 21;
      h.sandbox.location.pathname = '/c/conv-switch-2';
      h.convFiber.memoizedProps = { conversationId: 'conv-switch-2' };
      h.sandbox.__agyPersistent.sync();
      assert.equal(h.sandbox.__agyPersistent.getPredictionState('conv-switch-2').visible, true);
      await new Promise(r => setTimeout(r, 450));
    }
    assert.equal(startedCascades.length - beforeRoundtrip, 2, 'Switching back and forth (including via running chat) must make ZERO repeat Helium calls');

    // Only when a NEW turn runs on conv-switch-1 (stepCount advances 35 -> 40) should it generate a new prediction
    h.setStoreState({
      trajectorySummaries: {
        summaries: {
          'conv-switch-1': { status: 1, stepCount: 40, lastUserInputStepIndex: 38 },
          'conv-switch-2': { status: 1, stepCount: 18, lastUserInputStepIndex: 15 }
        }
      }
    });
    h.sandbox.location.pathname = '/c/conv-switch-1';
    h.convFiber.memoizedProps = { conversationId: 'conv-switch-1' };
    h.sandbox.__agyPersistent.sync();
    await new Promise(r => setTimeout(r, 520));
    assert.equal(startedCascades.length - beforeRoundtrip, 3, 'Advancing to a new turn invalidates old cache and generates once for the new turn');

    // 7. Right-click popover toggle can also turn Prompt Prediction back OFF cleanly
    switchBtn.dispatchEvent('contextmenu');
    predToggle = h.doc.querySelector('[data-testid="agy-persistent-toggle-prediction"]');
    assert.equal(predToggle.getAttribute('aria-checked'), 'true');
    predToggle.dispatchEvent('click');
    await new Promise(r => setTimeout(r, 20));
    assert.ok(h.rpcCalls.some(c => c.method === 'settings.set' && c.params?.patch?.promptPrediction === false));
  } finally {
    h.cleanup();
  }
});
