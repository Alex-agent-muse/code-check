// Fixture: one instance of each anti-pattern. Generic example code only.
const fs = require('fs');
const MAX_RETRIES = 3;
const config = { autoReply: true };

async function loadState() {
  try {
    return JSON.parse(fs.readFileSync('state.json', 'utf8'));
  } catch (e) {}
}

async function sync() {
  try {
    await fetch('https://example.com/api/items');
  } catch (e) {
    console.error('sync failed', e);
  }
}

function resetAuth() {
  try {
    doLogin();
  } catch (e) {
    fs.rmSync('auth', { recursive: true });
    process.exit(1);
  }
}

function saveCache() {
  let cache;
  try {
    cache = readCache();
  } catch (e) {
    cache = null;
    fs.writeFileSync('cache.json', JSON.stringify(cache));
  }
}

async function poll() {
  while (true) {
    await fetch('https://example.com/feed');
  }
}

function ensureKey(keyPath) {
  if (!fs.existsSync(keyPath)) {
    fs.writeFileSync(keyPath, generateKey());
  }
}

function check(flag) {
  if (flag = true) return 1;
  if (flag == false) return 2;
  return 0;
}

module.exports = { loadState, sync, resetAuth, saveCache, poll, ensureKey, check, config, MAX_RETRIES };
