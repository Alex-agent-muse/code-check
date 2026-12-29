// Fixture: the same jobs done the checklist way. Generic example code only.
const fs = require('fs');
const config = { autoReply: false };

function writeAtomic(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

async function fetchWithTimeout(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    return await fetch(url, { signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function sync(queue) {
  try {
    await fetchWithTimeout('https://example.com/api/items');
  } catch (e) {
    // transient until proven otherwise: record visibly, retry later
    queue.push({ op: 'sync', error: String(e), at: Date.now() });
    writeAtomic('queue.json', JSON.stringify(queue));
  }
}

function ensureKey(keyPath) {
  try {
    fs.writeFileSync(keyPath, generateKey(), { flag: 'wx', mode: 0o600 });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  return fs.readFileSync(keyPath);
}

async function poll(deadline) {
  let attempt = 0;
  while (Date.now() < deadline && attempt < 5) {
    attempt++;
    try {
      return await fetchWithTimeout('https://example.com/feed');
    } catch (e) {
      await new Promise(r => setTimeout(r, Math.min(30000, 1000 * 2 ** attempt)));
    }
  }
  throw new Error('poll: retries exhausted');
}

module.exports = { sync, ensureKey, poll, config };
