import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildPredictionPrompt,
  deletePredictionCacheEntry,
  extractPredictionTurnsFromTranscriptRecords,
  parsePredictionModelOutput,
  readPredictionCache,
  readPredictionContext,
  savePredictionCacheEntry
} from '../lib/prompt-prediction.mjs';
import { DEFAULT_SETTINGS, sanitizeSettings } from '../lib/settings.mjs';

test('promptPrediction defaults to false in DEFAULT_SETTINGS and sanitizeSettings unless explicitly enabled', () => {
  assert.equal(DEFAULT_SETTINGS.promptPrediction, false);
  assert.equal(sanitizeSettings({}).promptPrediction, false);
  assert.equal(sanitizeSettings({ promptPrediction: true }).promptPrediction, true);
  assert.equal(sanitizeSettings({ promptPrediction: false }).promptPrediction, false);
});

test('parsePredictionModelOutput parses Codex-style JSON suggestion and filters invalid / assistant-voice / filler outputs', () => {
  assert.equal(
    parsePredictionModelOutput('{"suggestion": "跑一遍完整测试并检查热更新"}'),
    '跑一遍完整测试并检查热更新'
  );
  assert.equal(
    parsePredictionModelOutput('```json\n{"suggestion": "Run the test suite and commit"}\n```'),
    'Run the test suite and commit'
  );
  assert.equal(parsePredictionModelOutput('{"suggestion": null}'), null);
  assert.equal(parsePredictionModelOutput('{"suggestion": "谢谢"}'), null);
  assert.equal(parsePredictionModelOutput('{"suggestion": "好的！"}'), null);
  assert.equal(parsePredictionModelOutput('{"suggestion": "Thanks!"}'), null);
  assert.equal(parsePredictionModelOutput('{"suggestion": "我可以帮你继续优化这部分代码"}'), null);
  assert.equal(
    parsePredictionModelOutput('{"suggestion": "加进现在的 agy-persistent 插件里"}', {
      lastUserText: '加进现在的 agy-persistent 插件里'
    }),
    null,
    'Must reject exact duplicate of the previous user prompt'
  );
});

test('extractPredictionTurnsFromTranscriptRecords resolves reverted branches, touched files, and suppresses pending ask_question', () => {
  const records = [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: '<USER_REQUEST>\n实现自动提示词功能\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>'
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      content: '旧分支将被回滚'
    },
    // Rewound back to step 1 on a new branch:
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      content: '已完成 Helium 预测引擎与 Tab 补全实现。',
      tool_calls: [
        { name: 'edit_file', args: JSON.stringify({ Path: 'F:/playground/agy-persistent/lib/client-ui.js' }) }
      ]
    }
  ];

  const extracted = extractPredictionTurnsFromTranscriptRecords(records);
  assert.equal(extracted.eligible, true);
  assert.equal(extracted.lastStepIndex, 1);
  assert.equal(extracted.lastUserText, '实现自动提示词功能');
  assert.equal(extracted.turns.length, 1);
  assert.equal(extracted.turns[0].assistant, '已完成 Helium 预测引擎与 Tab 补全实现。');
  assert.deepEqual(extracted.turns[0].touchedFiles, ['client-ui.js']);

  const prompt = buildPredictionPrompt(extracted.turns, 'zh-CN');
  assert.match(prompt, /client-ui\.js/);
  assert.match(prompt, /\{"suggestion": string \| null\}/);

  // Pending ask_question at end of turn must suppress prediction
  const withQuestion = [
    ...records,
    {
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      content: '请选择安装目标位置：',
      tool_calls: [{ name: 'ask_question', args: '{}' }]
    }
  ];
  assert.equal(extractPredictionTurnsFromTranscriptRecords(withQuestion).eligible, false);
});

test('readPredictionContext reads transcript.jsonl from brain directory cleanly', () => {
  const tempHome = mkdtempSync(join(tmpdir(), 'agy-pred-test-'));
  try {
    const cid = '8eaf7af1-4ab7-493c-ab13-988c77c2116b';
    const logDir = join(tempHome, '.gemini', 'antigravity', 'brain', cid, '.system_generated', 'logs');
    mkdirSync(logDir, { recursive: true });
    const lines = [
      JSON.stringify({
        step_index: 10,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\n加进现在的 agy-persistent 插件里\n</USER_REQUEST>'
      }),
      JSON.stringify({
        step_index: 11,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        content: '已接入 agy-persistent 并通过全部单元测试，是否现在发布 v1.1.0？'
      })
    ].join('\n');
    writeFileSync(join(logDir, 'transcript.jsonl'), lines, 'utf8');

    const ctx = readPredictionContext(cid, { home: tempHome, env: {}, uiLanguage: 'zh-CN' });
    assert.equal(ctx.ok, true);
    assert.equal(ctx.eligible, true);
    assert.equal(ctx.lastStepIndex, 11);
    assert.match(ctx.prompt, /是否现在发布 v1\.1\.0/);
  } finally {
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test('readPredictionCache, savePredictionCacheEntry, and deletePredictionCacheEntry persist per-conversation predictions atomically on disk', () => {
  const tempDataDir = mkdtempSync(join(tmpdir(), 'agy-pred-cache-'));
  try {
    assert.deepEqual(readPredictionCache(tempDataDir), {});

    savePredictionCacheEntry(tempDataDir, 'conv-alpha', {
      turnKey: 'conv-alpha:s:35:u:31',
      lastStepIndex: 34,
      text: '帮我把睡眠改成休眠并开启风扇强冷',
      dismissed: false,
      updatedAt: 1700000001000
    });
    savePredictionCacheEntry(tempDataDir, 'conv-beta', {
      turnKey: 'conv-beta:s:12:u:10',
      lastStepIndex: 11,
      text: '运行单元测试并提交代码',
      dismissed: true,
      updatedAt: 1700000002000
    });

    const loaded = readPredictionCache(tempDataDir);
    assert.equal(loaded['conv-alpha'].text, '帮我把睡眠改成休眠并开启风扇强冷');
    assert.equal(loaded['conv-alpha'].turnKey, 'conv-alpha:s:35:u:31');
    assert.equal(loaded['conv-beta'].dismissed, true);

    assert.equal(deletePredictionCacheEntry(tempDataDir, 'conv-alpha'), true);
    const afterDelete = readPredictionCache(tempDataDir);
    assert.equal(afterDelete['conv-alpha'], undefined);
    assert.equal(afterDelete['conv-beta'].text, '运行单元测试并提交代码');
  } finally {
    rmSync(tempDataDir, { recursive: true, force: true });
  }
});
