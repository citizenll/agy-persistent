import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { atomicWriteJson } from './atomic-fs.mjs';
import { getAppDataDir } from './paths.mjs';
import { normalizePersistentConversationId } from './persistent-mode.mjs';

const PREDICTION_TAIL_MAX_BYTES = 512 * 1024;
const PREDICTION_CACHE_FILENAME = 'predictions.json';
const MAX_PERSISTED_PREDICTIONS = 200;
const USER_REQUEST_TAG_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i;
const ADDITIONAL_METADATA_RE = /<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi;
const SYSTEM_MESSAGE_RE = /<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi;
const ASK_QUESTION_TOOL_RE = /(?:^|[:._/-])ask_question$/i;
const FILE_MUTATION_TOOL_RE = /(?:^|[:._/-])(?:edit_file|write_file|delete_file|multi_replace_file_content|replace_file_content)$/i;

const GENERIC_FILLER_RE = /^(?:ok|okay|yes|no|thanks|thank you|got it|good|nice|cool|great|好的|好|收到|谢谢|多谢|行|可以|不错|知道了|明白|嗯|哦)[.!！。~～?？]*$/i;
const ASSISTANT_VOICE_PREFIX_RE = /^(?:我可以|我来|我已经|我将|让我们|需要我|请问你|您是否|希望这|如有需要|i can |i will |i've |let me |would you like me |feel free to )/i;

function cleanUserText(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const match = raw.match(USER_REQUEST_TAG_RE);
  let text = match ? match[1] : raw;
  text = text
    .replace(ADDITIONAL_METADATA_RE, '')
    .replace(SYSTEM_MESSAGE_RE, '')
    .trim();
  return text;
}

function truncateMiddle(text, maxChars) {
  const clean = String(text || '').trim();
  if (clean.length <= maxChars) return clean;
  const head = Math.ceil(maxChars * 0.65);
  const tail = Math.max(40, maxChars - head - 5);
  return `${clean.slice(0, head).trimEnd()} … ${clean.slice(-tail).trimStart()}`;
}

function readTailJsonRecords(filePath, maxBytes = PREDICTION_TAIL_MAX_BYTES) {
  if (!filePath || !existsSync(filePath)) return [];
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0) return [];
    const size = Number(st.size);
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    const bytesRead = readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString('utf8', 0, bytesRead).split(/\r?\n/);
    if (start > 0) lines.shift();
    const out = [];
    for (const line of lines) {
      if (!line || !line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object') out.push(parsed);
      } catch {}
    }
    return out;
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

function resolveBranchRecords(records) {
  const steps = [];
  let lastIdx = -1;
  for (const step of records) {
    const idx = Number.isInteger(step?.step_index) ? step.step_index : -1;
    if (idx >= 0) {
      if (lastIdx >= 0 && idx <= lastIdx) {
        while (steps.length > 0) {
          const prev = steps.at(-1)?.step_index;
          if (Number.isInteger(prev) && prev >= idx) steps.pop();
          else break;
        }
      }
      lastIdx = idx;
    }
    steps.push(step);
  }
  return steps;
}

function extractFileBasenameFromArgs(rawArgs) {
  let obj = rawArgs;
  if (typeof rawArgs === 'string') {
    try { obj = JSON.parse(rawArgs); } catch { obj = null; }
  }
  if (!obj || typeof obj !== 'object') return '';
  for (const key of ['Path', 'TargetFile', 'path', 'target_file', 'file_path']) {
    let val = obj[key];
    if (typeof val === 'string' && val.trim()) {
      val = val.trim().replace(/^"(.*)"$/, '$1');
      if (val && !/persistent-goal\.json$/i.test(val)) {
        return basename(val.replaceAll('\\', '/'));
      }
    }
  }
  return '';
}

export function buildPredictionPrompt(turns, uiLanguage = 'zh-CN') {
  const validTurns = Array.isArray(turns)
    ? turns.filter(t => t && (t.user || t.assistant))
    : [];
  if (!validTurns.length) return '';

  const historyBlocks = validTurns.slice(-3).map((t, idx, arr) => {
    const isLatest = idx === arr.length - 1;
    const userPart = truncateMiddle(t.user || '', isLatest ? 650 : 350);
    const assistantPart = truncateMiddle(t.assistant || '', isLatest ? 1100 : 450);
    const filesPart = Array.isArray(t.touchedFiles) && t.touchedFiles.length > 0
      ? `\nTouched files: ${t.touchedFiles.slice(0, 6).join(', ')}`
      : '';
    return [
      `--- Turn ${idx + 1}${isLatest ? ' (Latest)' : ''} ---`,
      `User: ${userPart || '(none)'}`,
      `Assistant: ${assistantPart || '(completed tool actions)'}${filesPart}`
    ].join('\n');
  }).join('\n\n');

  const langHint = /^en/i.test(String(uiLanguage || ''))
    ? 'Match the language used by the User in the latest turn (default to English if ambiguous).'
    : '严格与最新一轮 User 使用的自然语言保持一致（中文对话输出自然简练的中文，英文对话输出英文）。';

  return [
    'You are a composer next-message predictor for an AI software engineering IDE (like Codex composer predictions).',
    'Based ONLY on the recent conversation turns below, predict the single most likely, concrete, actionable next message that the HUMAN USER will type into the chat input box.',
    '',
    'Rules:',
    '1. Write strictly from the HUMAN USER perspective addressing the coding agent (imperative request, direct answer to an open choice the assistant just asked, verification/test/commit follow-up, or next concrete iteration). NEVER write in the assistant voice.',
    `2. ${langHint}`,
    '3. Keep it short, natural, and directly sendable as-is: 4 to 36 Chinese characters (or 3 to 14 English words). Single line only. No surrounding quotes, no markdown formatting, no trailing period.',
    '4. Do NOT output empty pleasantries ("谢谢", "好的", "收到", "Thanks", "Looks good") and do NOT repeat the exact previous user message.',
    '5. If the task is completely finished with no natural next action or confidence is low, set "suggestion" to null.',
    '6. Do NOT call any tools and do NOT output any explanation. Return ONLY valid JSON matching this exact schema: {"suggestion": string | null}',
    '',
    historyBlocks
  ].join('\n');
}

export function parsePredictionModelOutput(rawOutput, { lastUserText = '' } = {}) {
  if (typeof rawOutput !== 'string' || !rawOutput.trim()) return null;
  let cleaned = rawOutput.trim();

  // Strip optional markdown code fences around JSON
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) cleaned = fenceMatch[1].trim();

  let candidate = null;
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
      if (parsed && typeof parsed === 'object') {
        if (parsed.suggestion === null) return null;
        if (typeof parsed.suggestion === 'string') candidate = parsed.suggestion;
      }
    } catch {
      return null;
    }
  } else {
    return null;
  }

  if (typeof candidate !== 'string') return null;
  let text = candidate
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, '')
    .trim();

  if (!text || text.length < 2 || text.length > 96) return null;
  if (text.includes('```') || /^[{\[]/.test(text)) return null;
  if (GENERIC_FILLER_RE.test(text)) return null;
  if (ASSISTANT_VOICE_PREFIX_RE.test(text)) return null;

  const prevNorm = String(lastUserText || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (prevNorm && text.toLowerCase() === prevNorm) return null;

  return text;
}

export function extractPredictionTurnsFromTranscriptRecords(records) {
  const steps = resolveBranchRecords(Array.isArray(records) ? records : []);
  if (!steps.length) {
    return { eligible: false, lastStepIndex: -1, lastUserText: '', turns: [] };
  }

  const lastStep = steps.at(-1);
  const lastStepIndex = Number.isInteger(lastStep?.step_index) ? lastStep.step_index : steps.length - 1;

  // Group into user-initiated turns
  const turns = [];
  let current = null;
  let latestStepHasPendingQuestion = false;

  for (const step of steps) {
    const source = String(step?.source || '').toUpperCase();
    const type = String(step?.type || '').toUpperCase();

    if (source === 'USER_EXPLICIT' || type === 'USER_INPUT') {
      const userText = cleanUserText(String(step?.content || ''));
      if (!userText) continue;
      current = {
        user: userText,
        assistant: '',
        touchedFiles: [],
        hasAssistantReply: false
      };
      turns.push(current);
      latestStepHasPendingQuestion = false;
      continue;
    }

    if (!current) continue;

    if (type === 'PLANNER_RESPONSE') {
      const content = String(step?.content || '').trim();
      if (content) {
        current.assistant = content;
        current.hasAssistantReply = true;
      }
      const calls = Array.isArray(step?.tool_calls) ? step.tool_calls : [];
      latestStepHasPendingQuestion = calls.some(c => ASK_QUESTION_TOOL_RE.test(String(c?.name || '')));
      for (const call of calls) {
        const name = String(call?.name || '');
        if (FILE_MUTATION_TOOL_RE.test(name)) {
          const fname = extractFileBasenameFromArgs(call?.args);
          if (fname && !current.touchedFiles.includes(fname)) {
            current.touchedFiles.push(fname);
          }
        }
      }
    }
  }

  const latestTurn = turns.at(-1);
  if (!latestTurn || !latestTurn.user || !latestTurn.hasAssistantReply || latestStepHasPendingQuestion) {
    return { eligible: false, lastStepIndex, lastUserText: latestTurn?.user || '', turns: [] };
  }

  const recentTurns = turns.slice(-3).map(({ user, assistant, touchedFiles }) => ({
    user,
    assistant,
    touchedFiles
  }));

  return {
    eligible: true,
    lastStepIndex,
    lastUserText: latestTurn.user,
    turns: recentTurns
  };
}

export function readPredictionContext(conversationId, {
  home = homedir(),
  env = process.env,
  uiLanguage = 'zh-CN'
} = {}) {
  const cid = normalizePersistentConversationId(conversationId);
  if (!cid) return { ok: false, eligible: false, lastStepIndex: -1 };
  const transcriptPath = join(getAppDataDir({ home, env }), 'brain', cid, '.system_generated', 'logs', 'transcript.jsonl');
  if (!existsSync(transcriptPath)) {
    return { ok: true, eligible: false, missingTranscript: true, conversationId: cid, lastStepIndex: -1 };
  }
  const records = readTailJsonRecords(transcriptPath);
  const extracted = extractPredictionTurnsFromTranscriptRecords(records);
  if (!extracted.eligible) {
    return {
      ok: true,
      eligible: false,
      conversationId: cid,
      lastStepIndex: extracted.lastStepIndex,
      lastUserText: extracted.lastUserText
    };
  }
  return {
    ok: true,
    eligible: true,
    conversationId: cid,
    lastStepIndex: extracted.lastStepIndex,
    lastUserText: extracted.lastUserText,
    turns: extracted.turns,
    prompt: buildPredictionPrompt(extracted.turns, uiLanguage)
  };
}

function sanitizePredictionEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const turnKey = typeof raw.turnKey === 'string' ? raw.turnKey.trim().slice(0, 200) : '';
  const sumStepCount = Number.isInteger(raw.sumStepCount) && raw.sumStepCount > 0 ? raw.sumStepCount : 0;
  const userStepIndex = Number.isInteger(raw.userStepIndex) && raw.userStepIndex >= 0 ? raw.userStepIndex : -1;
  const lastStepIndex = Number.isInteger(raw.lastStepIndex) ? raw.lastStepIndex : -1;
  if (!turnKey && sumStepCount <= 0 && lastStepIndex < 0) return null;
  const text = typeof raw.text === 'string' ? raw.text.trim().slice(0, 120) : '';
  const dismissed = Boolean(raw.dismissed);
  const updatedAt = Number.isFinite(Number(raw.updatedAt)) && Number(raw.updatedAt) > 0
    ? Math.trunc(Number(raw.updatedAt))
    : Date.now();
  return { turnKey, sumStepCount, userStepIndex, lastStepIndex, text, dismissed, updatedAt };
}

export function readPredictionCache(dataDir) {
  if (!dataDir) return {};
  const filePath = join(dataDir, PREDICTION_CACHE_FILENAME);
  if (!existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    const src = parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object'
      ? parsed.entries
      : parsed;
    if (!src || typeof src !== 'object') return {};
    const out = {};
    for (const [rawCid, rawEntry] of Object.entries(src)) {
      const cid = normalizePersistentConversationId(rawCid);
      const clean = cid ? sanitizePredictionEntry(rawEntry) : null;
      if (cid && clean) out[cid] = clean;
    }
    return out;
  } catch {
    return {};
  }
}

export function savePredictionCacheEntry(dataDir, conversationId, entry) {
  const cid = normalizePersistentConversationId(conversationId);
  const clean = cid ? sanitizePredictionEntry(entry) : null;
  if (!dataDir || !cid || !clean) return null;
  const current = readPredictionCache(dataDir);
  current[cid] = clean;
  const entries = Object.entries(current)
    .sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0))
    .slice(0, MAX_PERSISTED_PREDICTIONS);
  const pruned = Object.fromEntries(entries);
  atomicWriteJson(join(dataDir, PREDICTION_CACHE_FILENAME), { format: 1, entries: pruned });
  return clean;
}

export function deletePredictionCacheEntry(dataDir, conversationId) {
  const cid = normalizePersistentConversationId(conversationId);
  if (!dataDir || !cid) return false;
  const current = readPredictionCache(dataDir);
  if (!(cid in current)) return false;
  delete current[cid];
  atomicWriteJson(join(dataDir, PREDICTION_CACHE_FILENAME), { format: 1, entries: current });
  return true;
}
