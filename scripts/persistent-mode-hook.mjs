import { defaultPersistentDataDir, evaluatePersistentStop } from '../lib/persistent-mode.mjs';

const MAX_STDIN_BYTES = 256 * 1024;

async function readStdinJson() {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_STDIN_BYTES) return null;
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  return JSON.parse(text);
}

try {
  const payload = await readStdinJson();
  const result = payload
    ? evaluatePersistentStop(payload, { dataDir: defaultPersistentDataDir() })
    : {};
  process.stdout.write(JSON.stringify(result || {}) + '\n');
} catch {
  // Always fail open so hook errors never disrupt Antigravity's execution loop.
  process.stdout.write('{}\n');
}
