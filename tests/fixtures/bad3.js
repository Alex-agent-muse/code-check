// Fixture: round-1 review counterexamples that must be detected.
const fs = require('fs');

function swallowPromise(p) {
  return p.catch(() => {});
}

function readOrNull() {
  try {
    return readThing();
  } catch (e) {
    return null;
  }
}

function readOrEmpty() {
  try {
    return readThing();
  } catch (e) {
    return {};
  }
}

function loadAndSaveAfter() {
  let state;
  try {
    state = JSON.parse(fs.readFileSync('state.json', 'utf8'));
  } catch (e) {
    state = {};
  }
  fs.writeFileSync('state.json', JSON.stringify(state));
}

function loadInitEmptySaveAfter() {
  let cache = {};
  try {
    cache = readCache();
  } catch (e) {}
  saveCache(cache);
}

async function logMentionsRetry() {
  try {
    await doSync();
  } catch (e) {
    console.error('sync failed, will retry later', e);
  }
}

async function fetchSignalOnlyAfter(url) {
  const res = await fetch(url);
  const signal = makeSignal();
  return { res, signal };
}

const settings = { "autoReplyEnabled": true, enableAutoSend: true, auto_send_messages: true };

module.exports = { swallowPromise, readOrNull, readOrEmpty, loadAndSaveAfter, loadInitEmptySaveAfter, logMentionsRetry, fetchSignalOnlyAfter, settings };

const DEFAULT_CONFIG = { autoReply: true };
const defaultSettings = { autoSend: true };

function readOrEmptyList() {
  try {
    return readThing();
  } catch (e) {
    return [];
  }
}

function persistThenThrow() {
  let state;
  try {
    state = readThing();
  } catch (e) {
    state = {};
    saveState(state);
    throw e;
  }
  return state;
}
