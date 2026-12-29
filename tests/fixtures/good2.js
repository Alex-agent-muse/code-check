// Fixture: counterexamples that must NOT produce error/warn findings.
const fs = require('fs');

class Counter {
  #count = 0;
  bump() { this.#count++; return this.#count; }
}

async function fetchOk(url) {
  const ctrl = new AbortController();
  return fetch(url, { signal: ctrl.signal });
}

function cleanupAndRethrow(tmp) {
  try {
    doWork();
  } catch (e) {
    fs.unlinkSync(tmp);
    throw e;
  }
}

function readOrRecord(queue) {
  try {
    return readThing();
  } catch (e) {
    queue.push({ op: 'read', error: String(e) });
    return null;
  }
}

function mentionOnly() {
  console.log('autoReply: true would be bad');
  const note = "autoSend: true";
  return note;
}

const config = { autoReply: false, autoReplyEnabled: false };

module.exports = { Counter, fetchOk, cleanupAndRethrow, readOrRecord, mentionOnly, config };
