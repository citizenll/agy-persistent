import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PERSISTENT_BUDGET_MS,
  PERSISTENT_REFRESH_MS,
  analyzePersistentTurn,
  buildPersistentModePromptSection,
  evaluatePersistentStop,
  formatPersistentElapsed,
  hasActivePersistentSessions,
  hasBusyPersistentTurn,
  migrateLegacyPowertoolsSessions,
  readLatestUserTurnStartMs,
  readPersistentSessions,
  resolvePersistentDeadline,
  setPersistentSession
} from '../lib/persistent-mode.mjs';

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-persistent-mode-test-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('formatPersistentElapsed aligns with Codex timer pill across zh-CN, zh-TW, and en', () => {
  const sampleMs = (1 * 3600 + 40 * 60 + 18) * 1000;
  assert.equal(formatPersistentElapsed(sampleMs, 'zh-CN'), '1小时 40分钟 18秒');
  assert.equal(formatPersistentElapsed(sampleMs, 'zh-TW'), '1小時 40分鐘 18秒');
  assert.equal(formatPersistentElapsed(sampleMs, 'en'), '1h 40m 18s');

  assert.equal(formatPersistentElapsed(18_400, 'zh-CN'), '18秒');
  assert.equal(formatPersistentElapsed(0, 'zh-CN'), '0秒');
  assert.equal(formatPersistentElapsed((40 * 60 + 5) * 1000, 'zh-CN'), '40分钟 5秒');
  assert.equal(formatPersistentElapsed((40 * 60 + 5) * 1000, 'en'), '40m 5s');
});

test('resolvePersistentDeadline provides 24h rolling deadline and renews after 12h', () => {
  const t0 = Date.UTC(2026, 11, 28, 0, 0, 0);
  const initial = resolvePersistentDeadline({}, t0);
  assert.equal(initial.startedAt, t0);
  assert.equal(initial.renewedAt, t0);
  assert.equal(initial.renewed, false);
  assert.equal(initial.deadlineMs, t0 + PERSISTENT_BUDGET_MS);

  const before12h = resolvePersistentDeadline(initial, t0 + PERSISTENT_REFRESH_MS - 1000);
  assert.equal(before12h.renewed, false);
  assert.equal(before12h.renewedAt, t0);

  const after12h = resolvePersistentDeadline(initial, t0 + PERSISTENT_REFRESH_MS + 1000);
  assert.equal(after12h.renewed, true);
  assert.equal(after12h.renewedAt, t0 + PERSISTENT_REFRESH_MS + 1000);
  assert.equal(after12h.deadlineMs, after12h.renewedAt + PERSISTENT_BUDGET_MS);
});

test('readLatestUserTurnStartMs reads latest USER_INPUT created_at from transcript.jsonl', () => withTempDir(dir => {
  const cid = '8eaf7af1-4ab7-493c-ab13-988c77c2116b';
  const logsDir = join(dir, 'brain', cid, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const t1 = '2026-12-28T01:00:00.000Z';
  const t2 = '2026-12-28T02:15:30.500Z';
  const records = [
    { step_index: 0, type: 'USER_INPUT', content: 'first prompt', created_at: t1 },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: 'reply 1' },
    { step_index: 2, type: 'USER_INPUT', content: '<USER_REQUEST>second prompt</USER_REQUEST>', created_at: t2 },
    { step_index: 3, type: 'USER_INPUT', content: 'Error: The stream was interrupted', created_at: '2026-12-28T02:20:00.000Z' }
  ];
  writeFileSync(join(logsDir, 'transcript.jsonl'), records.map(r => JSON.stringify(r)).join('\n') + '\n');
  const resolved = readLatestUserTurnStartMs(cid, { appDataDir: dir });
  assert.equal(resolved, Date.parse(t2));
}));

test('evaluatePersistentStop tracks scratch workspace code edits, preserves activeTurnStartedAt across continuations, and clears it on completion', () => withTempDir(dataDir => {
  const cid = 'conv-game-session';
  const now = Date.UTC(2026, 11, 28, 3, 0, 0);
  const turnStartIso = new Date(now - 6018_000).toISOString(); // 1h 40m 18s ago
  setPersistentSession(dataDir, cid, true, { now });
  assert.equal(hasActivePersistentSessions(dataDir), true);

  const recordsRound0 = [
    { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>制作一款修仙炼丹小游戏</USER_REQUEST>', created_at: turnStartIso },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      content: 'Writing initial game build',
      tool_calls: [
        { name: 'write_file', args: { Path: 'C:\\Users\\test\\.gemini\\antigravity\\scratch\\alchemy-game\\main.lua' } },
        { name: 'run_command', args: { CommandLine: 'luac -p main.lua' } }
      ]
    },
    { step_index: 2, type: 'GENERIC', status: 'ok' },
    { step_index: 3, type: 'GENERIC', exit_code: 0 }
  ];

  // Round 0 mutated code in ~/.gemini/antigravity/scratch/<project>/ -> MUST continue for adversarial playtest & visual audit!
  const stop1 = evaluatePersistentStop({
    conversationId: cid,
    executionNum: 0,
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true
  }, { dataDir, transcriptRecords: recordsRound0, now });

  assert.equal(stop1.decision, 'continue');
  assert.match(stop1.reason, /制作一款修仙炼丹小游戏/);
  assert.match(stop1.reason, /Adversarial Playtest & Visual Craft Audit/);

  // activeTurnStartedAt must be hydrated from USER_INPUT created_at and kept busy!
  const sessionAfterStop1 = readPersistentSessions(dataDir, { now })[cid];
  assert.equal(sessionAfterStop1.activeTurnStartedAt, Date.parse(turnStartIso));
  assert.equal(hasBusyPersistentTurn(dataDir, { now }), true);

  // Round 1 runs playtest verification (including writing a temporary helper script under brain/<cid>/scratch/)
  // without mutating project files -> completes cleanly and clears activeTurnStartedAt!
  const recordsRound1 = [
    ...recordsRound0,
    {
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      content: 'Running live playtest and verifying screenshots',
      tool_calls: [
        { name: 'write_file', args: { Path: 'C:\\Users\\test\\.gemini\\antigravity\\brain\\conv-game-session\\scratch\\capture.mjs' } },
        { name: 'read_file', args: { Path: 'C:\\screenshots\\gameplay.png' } }
      ]
    },
    { step_index: 5, type: 'GENERIC', status: 'ok' },
    { step_index: 6, type: 'GENERIC', status: 'ok' }
  ];

  const stop2 = evaluatePersistentStop({
    conversationId: cid,
    executionNum: 1,
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true
  }, { dataDir, transcriptRecords: recordsRound1, now: now + 5000 });

  assert.deepEqual(stop2, {});
  const sessionAfterStop2 = readPersistentSessions(dataDir, { now: now + 5000 })[cid];
  assert.equal(sessionAfterStop2.activeTurnStartedAt, 0);
  assert.equal(hasBusyPersistentTurn(dataDir, { now: now + 5000 }), false);
}));

test('evaluatePersistentStop ignores transient stream-retry ERROR_MESSAGE on Q&A turns and trips 3-strike circuit breaker on text-only empty continuations', () => withTempDir(dataDir => {
  const cid = 'conv-qa-and-breaker';
  const now = Date.now();
  setPersistentSession(dataDir, cid, true, { now });

  // 1. Transient host stream retry before a clean Q&A response must NOT continue
  const qaWithRetry = [
    { step_index: 0, type: 'USER_INPUT', content: '这个项目的架构是什么？' },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: '' },
    { step_index: 2, type: 'ERROR_MESSAGE', content: '' },
    { step_index: 3, type: 'PLANNER_RESPONSE', content: '这是一个独立的 Antigravity 持续模式插件。' }
  ];
  const qaRes = evaluatePersistentStop({
    conversationId: cid,
    executionNum: 0,
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true
  }, { dataDir, transcriptRecords: qaWithRetry, now });
  assert.deepEqual(qaRes, {});

  // 2. Unfinished checklist step where model replies ONLY with plain text (0 tools) must trip 3-strike breaker
  const baseSteps = [
    { step_index: 10, type: 'USER_INPUT', content: 'Build feature X' },
    {
      step_index: 11,
      type: 'PLANNER_RESPONSE',
      content: 'Starting checklist',
      tool_calls: [{
        name: 'update_steps',
        args: JSON.stringify({
          steps: [
            { title: 'Step A', status: 'done' },
            { title: 'Step B', status: 'pending' }
          ]
        })
      }]
    },
    { step_index: 12, type: 'GENERIC', status: 'ok' }
  ];

  // Initial stop (executionNum 0) continues
  assert.equal(evaluatePersistentStop({
    conversationId: cid,
    executionNum: 0,
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true
  }, { dataDir, transcriptRecords: baseSteps, now }).decision, 'continue');

  // Strikes 1 and 2 continue, Strike 3 trips circuit breaker and stops!
  const withText1 = [...baseSteps, { step_index: 13, type: 'PLANNER_RESPONSE', content: 'Still thinking without calling tools...' }];
  assert.equal(evaluatePersistentStop({
    conversationId: cid,
    executionNum: 1,
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true
  }, { dataDir, transcriptRecords: withText1, now }).decision, 'continue');

  const withText2 = [...withText1, { step_index: 14, type: 'PLANNER_RESPONSE', content: 'Still replying text only...' }];
  assert.equal(evaluatePersistentStop({
    conversationId: cid,
    executionNum: 2,
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true
  }, { dataDir, transcriptRecords: withText2, now }).decision, 'continue');

  const withText3 = [...withText2, { step_index: 15, type: 'PLANNER_RESPONSE', content: 'Third text-only empty continuation...' }];
  assert.deepEqual(evaluatePersistentStop({
    conversationId: cid,
    executionNum: 3,
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true
  }, { dataDir, transcriptRecords: withText3, now }), {});
}));

test('analyzePersistentTurn handles >1 MB transcript files and buildPersistentModePromptSection includes dogfooding rules', () => withTempDir(dir => {
  const transcriptPath = join(dir, 'transcript.jsonl');
  const padding = 'x'.repeat(8000);
  const lines = [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>制作像素肉鸽游戏</USER_REQUEST>' })
  ];
  for (let i = 1; i <= 160; i++) {
    lines.push(JSON.stringify({ step_index: i, type: 'PLANNER_RESPONSE', content: padding }));
  }
  writeFileSync(transcriptPath, lines.join('\n') + '\n');
  const analysis = analyzePersistentTurn({ transcriptPath });
  assert.equal(analysis.userStepIndex, 0);
  assert.equal(analysis.userRequestText, '制作像素肉鸽游戏');

  const prompt = buildPersistentModePromptSection({ deadlineIso: '2026-12-29T00:00:00Z' });
  assert.match(prompt, /<persistent_mode>/);
  assert.match(prompt, /treat your first working build as Round 0/);
  assert.match(prompt, /The task deadline is 2026-12-29T00:00:00Z\./);
}));

test('migrateLegacyPowertoolsSessions seamlessly migrates active persistent sessions from agy-powertools once', () => withTempDir(pluginDataRoot => {
  const legacyDir = join(pluginDataRoot, 'agy-powertools');
  const newDir = join(pluginDataRoot, 'agy-persistent');
  mkdirSync(legacyDir, { recursive: true });
  mkdirSync(newDir, { recursive: true });

  setPersistentSession(legacyDir, '8eaf7af1-4ab7-493c-ab13-988c77c2116b', true);
  const res1 = migrateLegacyPowertoolsSessions(newDir);
  assert.equal(res1.migrated, true);
  assert.equal(res1.count, 1);
  assert.equal(Boolean(readPersistentSessions(newDir)['8eaf7af1-4ab7-493c-ab13-988c77c2116b']?.enabled), true);

  // Subsequent calls are a no-op once persistent-sessions.json exists
  setPersistentSession(legacyDir, 'second-legacy-conv', true);
  const res2 = migrateLegacyPowertoolsSessions(newDir);
  assert.equal(res2.migrated, false);
  assert.equal(readPersistentSessions(newDir)['second-legacy-conv'], undefined);
}));

test('evaluatePersistentStop continues when a daemon dev server keeps fullyIdle=false, while sleeping cleanly for active subagents and timers', () => withTempDir(dataDir => {
  const cid = 'conv-daemon-server';
  const now = 1_798_500_000_000;
  setPersistentSession(dataDir, cid, true, { now });

  // 1. Agent writes game code and starts a standing dev server (`IsDaemon: "true"`), keeping `fullyIdle: false`
  const round0WithServer = [
    {
      step_index: 0,
      type: 'USER_INPUT',
      created_at: '2026-12-29T00:00:00Z',
      content: '<USER_REQUEST>写一个网页弹珠游戏并启动预览服务打磨</USER_REQUEST>'
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      content: 'Writing initial HTML',
      tool_calls: [{ name: 'write_file', args: { Path: '"D:\\\\game\\\\index.html"', Content: '"<html></html>"' } }]
    },
    { step_index: 2, type: 'GENERIC', status: 'DONE', content: 'Created file.' },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      content: 'Starting dev server',
      tool_calls: [{
        name: 'run_command',
        args: {
          CommandLine: '"python -m http.server 8765 --bind 127.0.0.1"',
          IsDaemon: '"true"',
          WaitMsBeforeAsync: '1500'
        }
      }]
    },
    {
      step_index: 4,
      type: 'GENERIC',
      status: 'RUNNING',
      content: 'Tool is running as a background task with task id: conv-daemon-server/task-4'
    },
    { step_index: 5, type: 'PLANNER_RESPONSE', content: '初版已启动，可以预览了。' }
  ];

  // Must NOT be blocked by `fullyIdle: false` — must trigger Round-0 audit continuation!
  const stop1 = evaluatePersistentStop({
    conversationId: cid,
    executionNum: 0,
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: false
  }, { dataDir, transcriptRecords: round0WithServer, now });
  assert.equal(stop1.decision, 'continue', 'Daemon server with fullyIdle=false must NOT disable persistent continuation');
  assert.equal(readPersistentSessions(dataDir, { now })[cid].waitingOnAsyncWakeup, false);

  // 2. Agent now delegates live playtesting to `browser` subagent and stops to wait for wakeup
  const waitingForSubagent = [
    ...round0WithServer,
    {
      step_index: 6,
      type: 'PLANNER_RESPONSE',
      content: 'Launching browser subagent to playtest localhost:8765',
      tool_calls: [{ name: 'invoke_subagent', args: { TypeName: '"browser"', Role: '"Game Playtester"', Prompt: '"Playtest http://127.0.0.1:8765"' } }]
    },
    {
      step_index: 7,
      type: 'GENERIC',
      status: 'DONE',
      content: 'Created the following subagent:\n{\n  "conversationId": "sub-browser-001"\n}'
    },
    { step_index: 8, type: 'PLANNER_RESPONSE', content: '等待浏览器试玩结果返回。' }
  ];

  const stopWhileSubagentActive = evaluatePersistentStop({
    conversationId: cid,
    executionNum: 1,
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: false
  }, { dataDir, transcriptRecords: waitingForSubagent, now });
  assert.deepEqual(stopWhileSubagentActive, {}, 'Must sleep cleanly while subagent wakeup is pending');
  assert.equal(readPersistentSessions(dataDir, { now })[cid].waitingOnAsyncWakeup, true);
  assert.ok(readPersistentSessions(dataDir, { now })[cid].activeTurnStartedAt > 0);

  // 3. Subagent finishes and reports back; agent inspects screenshot and concludes with no further mutations
  const afterSubagentDone = [
    ...waitingForSubagent,
    {
      step_index: 9,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      content: '[Message] sender=sub-browser-001 content=Playtest passed 100%.'
    },
    {
      step_index: 10,
      type: 'PLANNER_RESPONSE',
      content: 'Reading verified playtest screenshot',
      tool_calls: [{ name: 'read_file', args: { Path: '"D:\\\\game\\\\shot.png"' } }]
    },
    { step_index: 11, type: 'GENERIC', status: 'DONE', content: 'Showing binary file' },
    { step_index: 12, type: 'PLANNER_RESPONSE', content: '全部实机试玩通过。' }
  ];

  // Dev server task-4 is STILL running (`fullyIdle: false`), so Stop hook must mark turn complete (`activeTurnStartedAt === 0`)
  const stopFinal = evaluatePersistentStop({
    conversationId: cid,
    executionNum: 1,
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: false
  }, { dataDir, transcriptRecords: afterSubagentDone, now });
  assert.deepEqual(stopFinal, {});
  const finalSession = readPersistentSessions(dataDir, { now })[cid];
  assert.equal(finalSession.activeTurnStartedAt, 0, 'Completed turn must clear activeTurnStartedAt even when daemon server stays alive');
  assert.equal(finalSession.waitingOnAsyncWakeup, false);
}));

test('evaluatePersistentStop ignores unmarked standing server commands and abandoned multi-round background tasks', () => withTempDir(dataDir => {
  const cid = 'conv-unmarked-server';
  const now = 1_798_500_100_000;
  setPersistentSession(dataDir, cid, true, { now });

  // Agent hung a non-daemon probe 5 rounds ago AND started `npx serve -l 8080` without `IsDaemon: true`
  const steps = [
    { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>搭建前端项目并预览</USER_REQUEST>' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"Invoke-WebRequest https://unpkg.com/three"' } }]
    },
    { step_index: 2, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: conv-unmarked-server/task-2' },
    { step_index: 3, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'write_file', args: { Path: '"D:\\\\app\\\\a.js"', Content: '"1"' } }] },
    { step_index: 4, type: 'GENERIC', status: 'DONE', content: 'Created' },
    { step_index: 5, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'write_file', args: { Path: '"D:\\\\app\\\\b.js"', Content: '"2"' } }] },
    { step_index: 6, type: 'GENERIC', status: 'DONE', content: 'Created' },
    { step_index: 7, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'write_file', args: { Path: '"D:\\\\app\\\\c.js"', Content: '"3"' } }] },
    { step_index: 8, type: 'GENERIC', status: 'DONE', content: 'Created' },
    {
      step_index: 9,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"npx serve -l 8080 D:\\\\app"' } }]
    },
    { step_index: 10, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: conv-unmarked-server/task-10' },
    { step_index: 11, type: 'PLANNER_RESPONSE', content: '服务已启动。' }
  ];

  const analysis = analyzePersistentTurn({ transcriptRecords: steps });
  assert.equal(analysis.hasPendingAsyncWakeup, false, 'Abandoned task-2 and unmarked `npx serve` task-10 must not count as pending wakeups');

  const res = evaluatePersistentStop({
    conversationId: cid,
    executionNum: 0,
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: false
  }, { dataDir, transcriptRecords: steps, now });
  assert.equal(res.decision, 'continue', 'Must still fire Round-0 audit continuation despite unmarked server & abandoned probe');
}));
