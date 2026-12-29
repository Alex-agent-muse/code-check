#!/usr/bin/env node
// code-check — pre-submit lint for the failure modes that actually get code
// rejected in review. Derived from a 14-item checklist in three classes:
//
//   A. Failure paths not designed (~10 of 24 rejections)
//   B. Non-idempotent repeats / state advanced by the wrong event (~8)
//   C. External platform semantics guessed, not verified (~6)
//
// This tool mechanically checks what can be checked statically and prints
// the rest as a manual reminder. It is a heuristic linter, not a proof:
// every finding says "look here", not "this is certainly a bug".
//
// Usage:
//   code-check [paths...]        scan files/dirs (default: current dir)
//   code-check --json [paths...] machine-readable output
//   code-check --strict          warnings also fail (exit 1)
//   code-check --no-manual       skip the manual checklist reminder
//   code-check --self-test       run bundled fixture tests
//
// Exit code: 1 if any error-level finding (or any warning with --strict);
// 2 on usage errors (unknown flag, missing path, zero files scanned) —
// a scan that checked nothing must never look like a clean pass.

'use strict';
const fs = require('fs');
const path = require('path');

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'data', 'dist', 'build', 'vendor',
  '__pycache__', '.venv', 'venv', 'coverage', '.next', 'target',
  // Test fixtures deliberately contain anti-patterns; scanning them in a
  // normal run only produces noise. An explicitly named path overrides
  // this (see collectFiles), which is how --self-test reaches them.
  'fixtures', '__fixtures__',
]);
const EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.py', '.sh',
  '.json', '.yaml', '.yml']);

// ---------------------------------------------------------------- findings
const findings = [];
let currentLines = []; // lines of the file being scanned, for ignore comments
const fileLines = new Map(); // file -> lines, kept for cross-file rules
function report(sev, rule, item, file, line, msg, snippet) {
  // Suppression: `// code-check-ignore` (optionally + rule id) on the same
  // or preceding line. Use it with a reason; it is the documented-decision
  // escape hatch, not a silencer for real findings. Cross-file rules
  // (constant-multi-define) report after scanning, when currentLines no
  // longer holds the right file, so fall back to the per-file map.
  const lines = currentLines.length ? currentLines : (fileLines.get(file) || []);
  for (const ln of [lines[line - 1], lines[line - 2]]) {
    if (ln && ln.includes('code-check-ignore') &&
        (!ln.includes('code-check-ignore ') || ln.includes(rule))) return;
  }
  findings.push({ sev, rule, item, file, line, msg, snippet: (snippet || '').trim().slice(0, 110) });
}

function lineOf(src, idx) {
  let n = 1;
  for (let i = 0; i < idx && i < src.length; i++) if (src[i] === '\n') n++;
  return n;
}
function lineText(src, idx) {
  const s = src.lastIndexOf('\n', idx - 1) + 1;
  let e = src.indexOf('\n', idx);
  if (e < 0) e = src.length;
  return src.slice(s, e);
}

// Extract a brace-balanced block starting at the '{' at openIdx.
// Returns {body, end} or null. Naive about strings/comments containing
// braces, which is acceptable for a heuristic linter.
function braceBlock(src, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    const c = src[i];
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return { body: src.slice(openIdx + 1, i), end: i };
    }
  }
  return null;
}

// Blank out a matched span preserving length and newlines, so offsets and
// line numbers in the cleaned text still map to the original source.
function blank(span) {
  return span.replace(/[^\n]/g, ' ');
}
// Comment syntax is language-specific: '#' starts a comment in Python /
// shell / YAML but is a private-field marker in JS; '//' is a comment in
// JS but floor division in Python. Stripping the wrong one eats real code.
function stripComments(code, ext) {
  if (ext === '.py' || ext === '.sh' || ext === '.yaml' || ext === '.yml') {
    return code.replace(/#.*$/gm, blank);
  }
  if (ext === '.json') return code; // JSON has no comments
  return code
    .replace(/\/\*[\s\S]*?\*\//g, blank)
    .replace(/(^|[^:])(\/\/.*)$/gm, (m, pre, rest) => pre + blank(rest));
}
function stripStrings(code) {
  return code
    .replace(/'(?:[^'\\\n]|\\.)*'/g, blank)
    .replace(/"(?:[^"\\\n]|\\.)*"/g, blank)
    .replace(/`(?:[^`\\]|\\.)*`/g, blank);
}
// Like stripStrings, but a quoted string immediately followed by ':' is a
// key ("autoReply": true) — keep its text so key-based rules still see it,
// while string *values* and log lines mentioning the key are blanked.
function stripStringsKeepKeys(code) {
  return code.replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g,
    (m, offset, whole) => {
      const after = whole.slice(offset + m.length, offset + m.length + 8);
      if (m[0] !== '`' && /^\s*:/.test(after)) {
        return ' ' + m.slice(1, -1) + ' ';
      }
      return blank(m);
    });
}
// Balanced-paren argument text starting at the '(' at openIdx, or null.
function parenArgs(src, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    const c = src[i];
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return src.slice(openIdx + 1, i);
    }
  }
  return null;
}

// Index of the ')' matching the '(' at openIdx, or -1.
function parenEnd(src, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    if (src[i] === '(') depth++;
    else if (src[i] === ')' && --depth === 0) return i;
  }
  return -1;
}

// ------------------------------------------------------------------- rules
// Each rule: id, checklist item, severity, check(file, src, ext)

const DESTRUCTIVE = /\b(rmSync|rmdirSync|unlinkSync|unlink|rmdir|process\.exit|logout|signOut|destroy|dropTable|truncate|DELETE\s+FROM)\b|\brm\s+-rf\b/;
const LOG_ONLY = /^\s*(console\.(log|warn|error|info|debug)|logger\.\w+|log\.\w+|print|echo)\s*\(/;
const RECOVERS = /\b(throw|return|notify|enqueue|retry|schedule|record|persist|save|write|append|push|setTimeout|alert|report|dead.?letter)\b/i;

function checkCatchBlocks(file, src, ext) {
  // Promise .catch(() => {}) / .catch(() => null): swallowed, no record.
  const promiseRe = /\.catch\s*\(\s*(?:\([^)]*\)|\w+)\s*=>\s*(\{\s*\}|null|undefined|false)\s*\)/g;
  let pm;
  const cleanSrc = stripStrings(stripComments(src, ext));
  while ((pm = promiseRe.exec(cleanSrc)) !== null) {
    report('warn', 'swallowed-error', 'A3', file, lineOf(src, pm.index),
      '.catch(() => ...) discards the error: retry it or record it visibly, do not swallow',
      lineText(src, pm.index));
  }
  const re = /\bcatch\s*(\([^)]*\))?\s*\{/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const open = src.indexOf('{', m.index);
    const blk = braceBlock(src, open);
    if (!blk) continue;
    const line = lineOf(src, m.index);
    const body = stripComments(blk.body, ext).trim();
    // String contents must not count as recovery: console.error('will
    // retry') is still log-only. Test RECOVERS on string-stripped body.
    const bodyNoStr = stripStrings(body);
    const snip = lineText(src, m.index);

    // A3: empty catch — failure silently swallowed. A reason comment
    // ("best effort", "already gone") makes it a documented decision:
    // info only. Bare empty catch is a warning.
    if (body === '') {
      const hasReason = /\/\*|\/\//.test(blk.body);
      report(hasReason ? 'info' : 'warn', 'empty-catch', 'A3', file, line,
        hasReason
          ? 'empty catch with reason comment: confirm the reason still holds'
          : 'bare empty catch: failure silently swallowed; handle it or document why ignoring is safe', snip);
      // no continue: an empty catch can still feed an empty-initialised
      // variable into a persist after the block (persist-empty below)
    }
    // A3: log-only catch — nobody is told, nothing is retried or recorded
    const stmts = body.split(';').map(s => s.trim()).filter(Boolean);
    if (stmts.length > 0 && stmts.every(s => LOG_ONLY.test(s)) && !RECOVERS.test(bodyNoStr)) {
      report('warn', 'log-only-catch', 'A3', file, line,
        'catch only logs: failure must be retried or land in a visible record, not just a log line', snip);
    }
    // A3: catch that only returns null/undefined/false — caller cannot tell
    // "failed" from "genuinely empty", and nothing is recorded.
    if (/^return\s+(null|undefined|false)\s*;?$/.test(body)) {
      report('warn', 'swallowed-error', 'A3', file, line,
        'catch only returns null/undefined/false: failure is indistinguishable from empty; record or rethrow', snip);
    }
    // A1: destructive action on an unclassified error. If you cannot tell
    // transient from permanent, treat as transient: never delete / log out /
    // exit the process on a guess. Cleanup-then-rethrow is a different
    // shape (error still propagates): info only.
    if (DESTRUCTIVE.test(bodyNoStr)) {
      const rethrows = /\bthrow\b/.test(bodyNoStr);
      report(rethrows ? 'info' : 'warn', 'destructive-in-catch', 'A1', file, line,
        rethrows
          ? 'destructive cleanup in catch but error is rethrown: confirm the cleanup is safe on transient errors'
          : 'destructive action in catch (delete/exit/logout): is this error proven permanent, not transient?', snip);
    }
    // A2: read failure persisted back as empty/default, wiping real data.
    // Three shapes: persist inside the catch; return {} / [] as if the
    // read succeeded empty; assign empty in catch (or init empty before
    // try) and persist that variable after the catch block.
    // Persist call names, minus error-recording saves: saveErrorRecord(e)
    // records the failure (recovery), it does not persist the emptied
    // variable — `timer = null; saveErrorRecord(e)` must not match.
    const persistCallNames = [...bodyNoStr.matchAll(
      /\b(writeFile\w*|persist\w*|save\w*|store\w*|flush\w*|setItem)\s*\(/g)]
      .map(x => x[1]).filter(n => !/error/i.test(n));
    let persistEmpty = false;
    let persistSev = 'error';
    if (/=\s*(null|\[\]|\{\}|''|"")\s*;/.test(bodyNoStr) && persistCallNames.length) {
      persistEmpty = true;
    } else if (/^return\s+(\{\s*\}|\[\s*\])\s*;?$/.test(body)) {
      // No persist in sight: the caller may or may not save the empty
      // container. Warn, not error — error needs an actual write.
      persistEmpty = true;
      persistSev = 'warn';
    } else {
      const emptyVars = new Set();
      for (const vm of bodyNoStr.matchAll(/([\w$]+)\s*=\s*(?:null|\[\s*\]|\{\s*\}|''|"")\s*;/g)) {
        emptyVars.add(vm[1]);
      }
      if (body === '' || stmts.every(s => LOG_ONLY.test(s))) {
        const before = src.slice(Math.max(0, m.index - 600), m.index);
        for (const vm of before.matchAll(/\b(?:let|var)\s+([\w$]+)\s*=\s*(?:null|\[\s*\]|\{\s*\})\s*;/g)) {
          emptyVars.add(vm[1]);
        }
      }
      const after = stripStrings(src.slice(blk.end + 1, blk.end + 1201));
      for (const v of emptyVars) {
        const persistCall = new RegExp(
          `\\b(?:writeFile\\w*|persist\\w*|save(?!\\w*[Ee]rror)\\w*|store\\w*|flush\\w*|setItem)\\s*\\([^)]*\\b${v}\\b`);
        if (persistCall.test(after)) { persistEmpty = true; break; }
      }
    }
    if (persistEmpty) {
      // Rethrowing after the write still wrote, but the error propagates
      // and (for the saved-after-catch shape) the save may never run:
      // downgrade one level, like destructive-in-catch.
      if (persistSev === 'error' && /\bthrow\b/.test(bodyNoStr)) persistSev = 'warn';
      report(persistSev, 'persist-empty-on-error', 'A2', file, line,
        persistSev === 'warn' && /^return\s/.test(body)
          ? 'catch returns empty container as if the read succeeded empty: if the caller persists it, the original is wiped; read failure is not empty data'
          : 'read failure becomes empty/default and is persisted (in catch or saved after the catch): read failure is not empty data; this can wipe the original', snip);
    }
    // A4: recursive retry from catch with no attempt counter in sight
    const before = src.slice(Math.max(0, m.index - 4000), m.index);
    const fnMatch = [...before.matchAll(/(?:async\s+)?function\s+(\w+)|const\s+(\w+)\s*=\s*(?:async\s*)?\(/g)].pop();
    if (fnMatch) {
      const fnName = fnMatch[1] || fnMatch[2];
      if (fnName && new RegExp(`\\b${fnName}\\s*\\(`).test(body) &&
          !/attempt|retries|tries|maxRetry|backoff/i.test(before.slice(fnMatch.index) + body)) {
        report('warn', 'retry-no-cap', 'A4', file, line,
          `recursive retry of ${fnName}() in catch with no attempt cap/backoff in sight`, snip);
      }
    }
  }
}

function checkPythonExcept(file, src) {
  const lines = src.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*except\b.*:\s*$/.test(lines[i])) continue;
    const indent = lines[i].match(/^\s*/)[0].length;
    const body = [];
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j].trim() === '') continue;
      if (lines[j].match(/^\s*/)[0].length <= indent) break;
      body.push(lines[j].trim());
    }
    if (body.length === 1 && body[0] === 'pass') {
      report('warn', 'empty-catch', 'A3', file, i + 1,
        'except: pass — failure silently swallowed; handle it or comment why ignoring is safe', lines[i]);
    } else if (body.length === 1 && /^return\s+(None|False|\{\s*\}|\[\s*\])$/.test(body[0])) {
      const empty = /\{\s*\}|\[\s*\]/.test(body[0]);
      // Empty container with no persist in sight: warn, like the JS rule.
      report('warn', empty ? 'persist-empty-on-error' : 'swallowed-error',
        empty ? 'A2' : 'A3', file, i + 1,
        empty
          ? 'except returns empty container as if the read succeeded empty: if the caller persists it, the original is wiped; read failure is not empty data'
          : 'except only returns None/False: failure is indistinguishable from empty; record or re-raise', lines[i]);
    } else if (body.length > 0 && body.every(s => /^(print|logging\.\w+|logger\.\w+)\s*\(/.test(s))) {
      report('warn', 'log-only-catch', 'A3', file, i + 1,
        'except only logs: retry it or record it visibly', lines[i]);
    }
    if (body.some(s => /\b(os\.remove|shutil\.rmtree|sys\.exit|os\._exit)\b/.test(s))) {
      const reraises = body.some(s => /^raise\b/.test(s));
      report(reraises ? 'info' : 'warn', 'destructive-in-catch', 'A1', file, i + 1,
        reraises
          ? 'destructive cleanup in except but error is re-raised: confirm the cleanup is safe on transient errors'
          : 'destructive action in except: is this error proven permanent, not transient?', lines[i]);
    }
  }
}

function checkNetworkTimeout(file, src, ext) {
  // Only the call's own argument list counts: a `signal`/`timeout` variable
  // mentioned in following code does not time out this call, and one inside
  // a string literal does not either.
  const clean = stripStrings(stripComments(src, ext));
  if (ext === '.py') {
    const re = /\b(requests\.(get|post|put|delete|head|request)|urlopen)\s*\(/g;
    let m;
    while ((m = re.exec(clean)) !== null) {
      const args = parenArgs(clean, clean.indexOf('(', m.index)) || '';
      if (!/timeout\s*=/.test(args)) {
        report('warn', 'network-no-timeout', 'A5', file, lineOf(src, m.index),
          `${m[1]} without timeout= in its arguments: one hung call blocks the whole batch`, lineText(src, m.index));
      }
    }
    return;
  }
  const re = /\bfetch\s*\(/g;
  let m;
  while ((m = re.exec(clean)) !== null) {
    // Not the global fetch: obj.fetch(...) / this.fetch(...) is some
    // client's own method, and fetch(...) { ... } is a method definition
    // (class/object/Worker handler), not a call.
    const before = clean.slice(0, m.index).replace(/\s+$/, '');
    if (before.endsWith('.') || /\bfunction$/.test(before)) continue;
    const openIdx = clean.indexOf('(', m.index);
    const closeIdx = parenEnd(clean, openIdx);
    if (closeIdx >= 0 && /^\s*\{/.test(clean.slice(closeIdx + 1, closeIdx + 40)) &&
        /(^|[;{,}]|\b(async|static|get|set|export|default))\s*$/.test(before)) continue;
    const args = parenArgs(clean, openIdx) || '';
    if (!/\bsignal\b|AbortSignal|timeout/i.test(args)) {
      report('warn', 'network-no-timeout', 'A5', file, lineOf(src, m.index),
        'fetch() with no signal/timeout in its arguments: one hung call blocks the whole batch', lineText(src, m.index));
    }
  }
  // axios / http.request style
  const re2 = /\b(axios\.(get|post|put|delete|request)|https?\.(get|request))\s*\(/g;
  while ((m = re2.exec(clean)) !== null) {
    const args = parenArgs(clean, clean.indexOf('(', m.index)) || '';
    if (!/timeout/i.test(args)) {
      report('warn', 'network-no-timeout', 'A5', file, lineOf(src, m.index),
        `${m[1]} with no timeout in its arguments`, lineText(src, m.index));
    }
  }
}

function checkRetryLoop(file, src) {
  const re = /\b(while\s*\(\s*true\s*\)|for\s*\(\s*;\s*;\s*\))\s*\{/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const blk = braceBlock(src, src.indexOf('{', m.index));
    if (!blk) continue;
    const body = blk.body;
    const isRetryish = /\b(fetch|request|send|connect|retry|attempt)\b/i.test(body);
    const hasCap = /attempt|retries|tries|maxRetry|deadline|Date\.now\(\)\s*[<>]/i.test(body);
    const hasBreak = /\bbreak\b|\breturn\b|\bthrow\b/.test(body);
    if (isRetryish && !hasCap) {
      report('warn', 'retry-no-cap', 'A4', file, lineOf(src, m.index),
        'unbounded retry loop: needs backoff, attempt cap, and expiry', lineText(src, m.index));
    } else if (!hasBreak && !/await|sleep|setTimeout/.test(body)) {
      report('warn', 'retry-no-cap', 'A4', file, lineOf(src, m.index),
        'infinite loop with no break/return/throw and no await: check it can ever exit', lineText(src, m.index));
    }
  }
}

function checkNonAtomicWrite(file, src) {
  // Writing state/config JSON in place: a crash mid-write corrupts it.
  // Acceptable if the file anywhere uses tmp+rename.
  const hasRename = /renameSync|rename\(|os\.replace|shutil\.move/.test(src);
  if (hasRename) return;
  const re = /\b(writeFileSync|writeFile)\s*\(\s*([^,)]+)/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const target = m[2];
    if (/config|state|settings|\.json|store|db|queue|session|auth/i.test(target)) {
      report('warn', 'write-no-atomic', 'A2', file, lineOf(src, m.index),
        'state/config written in place with no tmp+rename in file: crash mid-write corrupts it', lineText(src, m.index));
    }
  }
  if (/open\([^)]*['"]w['"]\)/.test(src) && /json\.dump\s*\(/.test(src) && !/os\.replace/.test(src)) {
    const idx = src.search(/json\.dump\s*\(/);
    report('warn', 'write-no-atomic', 'A2', file, lineOf(src, idx),
      'json.dump straight to target file: write tmp then os.replace', lineText(src, idx));
  }
}

function checkCheckThenAct(file, src) {
  // existsSync(x) ... writeFileSync(x) — two processes both see "missing"
  // and both create; the later write clobbers the earlier. Use flag 'wx'.
  const re = /\bif\s*\(\s*!?\s*(?:fs\.)?existsSync\s*\(\s*([\w.$[\]'"]+)\s*\)/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const target = m[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const window = src.slice(m.index, m.index + 300);
    if (new RegExp(`writeFileSync\\s*\\(\\s*${target}\\b`).test(window) &&
        !/flag\s*:\s*['"]wx['"]/.test(window)) {
      report('warn', 'check-then-act', 'B10', file, lineOf(src, m.index),
        'existsSync then writeFileSync on same path: race; create with flag "wx" and read on EEXIST', lineText(src, m.index));
    }
  }
}

function checkDefaultAutoOn(file, src, ext) {
  // Defaults must not act outward on their own (auto-reply/send/post on).
  // Covers camelCase / snake_case / kebab names, enable-prefixed and
  // -Enabled-suffixed variants, quoted keys ("autoReply": true in JSON),
  // and .json/.yaml/.yml config files. Comments and string values are
  // stripped (quoted keys kept) so docs/log lines do not match.
  // `x.autoReply = true` (explicit runtime opt-in) is not a default; only
  // `key: true` counts, error in a config/defaults object or config file.
  const clean = stripStringsKeepKeys(stripComments(src, ext));
  const isConfigFile = ext === '.json' || ext === '.yaml' || ext === '.yml';
  const value = (ext === '.yaml' || ext === '.yml') ? '(?:true|yes|on)' : 'true';
  const re = new RegExp(
    '\\b((?:enable[_-]?)?auto[_-]?(?:reply|replies|send|post|approve|respond|message)' +
    '(?:[_-]?(?:enabled|messages?|replies))?)\\s*:\\s*' + value + '\\b', 'gi');
  let m;
  while ((m = re.exec(clean)) !== null) {
    const before = clean.slice(Math.max(0, m.index - 200), m.index);
    // Container name containing config/default/options/settings anywhere,
    // including camelCase and UPPER_SNAKE (defaultSettings, DEFAULT_CONFIG,
    // appConfig) where \b around the keyword does not exist. The name must
    // be assigned an object literal (or be a nested defaults:/config: key)
    // with no closing brace between it and this key.
    const inConfig = isConfigFile ||
      /[\w$]*(?:config|defaults?|options|settings)[\w$]*\s*[:=]\s*\{[^}]*$/i.test(before);
    report(inConfig ? 'error' : 'warn', 'default-auto-on', 'C14', file, lineOf(clean, m.index),
      `${m[1]}: true in ${inConfig ? 'a config/defaults object or config file' : 'an object literal'}: outward-acting features must default off, opt-in explicitly`,
      lineText(src, m.index));
  }
}

function checkBooleanSuspicious(file, src, ext) {
  const lines = src.split('\n');
  lines.forEach((ln, i) => {
    const code = stripStrings(stripComments(ln, ext));
    // assignment inside condition: if (x = y). Warn, not error: the
    // assign-and-test idiom is sometimes deliberate.
    if (/\b(if|while)\s*\(\s*[\w.$[\]]+\s*=[^=]/.test(code)) {
      report('warn', 'boolean-suspicious', 'C11', file, i + 1,
        'assignment inside condition — did you mean === ?', ln);
    }
    // !x == y / !x === y precedence trap
    if (/![\w.$[\]() ]+\s*===?\s/.test(code) && !/!==/.test(code.replace(/![\w.$[\]() ]+\s*===?\s/, ''))) {
      if (/^\s*(if|while|return|const|let|var)?[^=]*![\w.$[\]]+\s*===?\s*[\w'"]/.test(code)) {
        report('warn', 'boolean-suspicious', 'C11', file, i + 1,
          '!x === y parses as (!x) === y — check the boolean is not inverted', ln);
      }
    }
    // x == false / x == true with loose equality
    if (/[^=!<>]==\s*(true|false)\b/.test(code)) {
      report('warn', 'boolean-suspicious', 'C11', file, i + 1,
        'loose == against boolean literal: truthiness traps; use explicit check', ln);
    }
  });
}

function checkDaemonHeartbeat(file, src) {
  const looksDaemon = /\b(watch|daemon|server|listen|setInterval|while\s*\(\s*true)/i.test(src) &&
    /\b(setInterval|createServer|listen\s*\()/.test(src);
  if (!looksDaemon) return;
  if (!/heartbeat|health|watchdog|lock/i.test(src)) {
    report('info', 'daemon-no-heartbeat', 'A6', file, 1,
      'long-running process with no heartbeat/health/lock mention: if it dies, who notices?', '');
  }
}

function checkDedupHint(file, src) {
  const handlesInbound = /\b(webhook|inbox|onMessage|messages\.upsert|handleMessage|incoming)\b/i.test(src);
  if (!handlesInbound) return;
  if (!/dedup|idempoten|seen|msgId|messageId|alreadyProcessed/i.test(src)) {
    report('info', 'no-dedup-hint', 'B7', file, 1,
      'inbound message handling with no dedup/idempotency key in sight: delivery is at-least-once, running twice must not act twice', '');
  }
}

// Cross-file: same UPPER_SNAKE constant defined in multiple places (C13).
const constDefs = new Map(); // name -> [{file,line,value}]
function collectConsts(file, src) {
  const re = /\b(?:const|let|var)\s+([A-Z][A-Z0-9_]{2,})\s*=\s*([^;\n]+)/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const name = m[1];
    if (!constDefs.has(name)) constDefs.set(name, []);
    constDefs.get(name).push({ file, line: lineOf(src, m.index), value: m[2].trim() });
  }
  const pyRe = /^([A-Z][A-Z0-9_]{2,})\s*=\s*(.+)$/gm;
  while ((m = pyRe.exec(src)) !== null) {
    const name = m[1];
    if (!constDefs.has(name)) constDefs.set(name, []);
    constDefs.get(name).push({ file, line: lineOf(src, m.index), value: m[2].trim() });
  }
}
function reportConstDupes() {
  for (const [name, defs] of constDefs) {
    const files = new Set(defs.map(d => d.file));
    if (defs.length < 2) continue;
    const values = new Set(defs.map(d => d.value));
    // Suppression on any one definition silences the cross-file finding;
    // report() alone only sees the first definition's lines.
    const suppressed = defs.some(d => {
      const lines = fileLines.get(d.file) || [];
      return [lines[d.line - 1], lines[d.line - 2]].some(ln => ln &&
        ln.includes('code-check-ignore') &&
        (!ln.includes('code-check-ignore ') || ln.includes('constant-multi-define')));
    });
    if (suppressed) continue;
    const sev = values.size > 1 ? 'warn' : 'info';
    const where = defs.map(d => `${d.file}:${d.line}`).join(', ');
    report(sev, 'constant-multi-define', 'C13', defs[0].file, defs[0].line,
      `${name} defined ${defs.length}x (${where})${values.size > 1 ? ' with DIFFERENT values' : ''}: one definition source only`, '');
  }
}

// ------------------------------------------------------------------ driver
// Explicitly named targets are never skipped: `code-check data/` or
// `code-check tests/fixtures` scans them even though SKIP_DIRS would skip
// those names when found while walking a parent. Missing targets are
// collected as errors, not silently ignored.
function collectFiles(targets) {
  const out = [];
  const missing = [];
  const walk = (p, explicit) => {
    let st;
    try { st = fs.statSync(p); } catch { missing.push(p); return; }
    if (st.isDirectory()) {
      if (!explicit && SKIP_DIRS.has(path.basename(p))) return;
      for (const e of fs.readdirSync(p)) walk(path.join(p, e), false);
    } else if (explicit || EXTS.has(path.extname(p))) {
      out.push(p);
    }
  };
  targets.forEach(t => walk(t, true));
  return { files: out, missing };
}

function scanFile(file) {
  let src;
  try { src = fs.readFileSync(file, 'utf8'); } catch { return; }
  currentLines = src.split('\n');
  fileLines.set(file, currentLines);
  const ext = path.extname(file);
  if (ext === '.json' || ext === '.yaml' || ext === '.yml') {
    checkDefaultAutoOn(file, src, ext);
    return;
  }
  if (ext === '.py') {
    checkPythonExcept(file, src);
  } else if (ext !== '.sh') {
    checkCatchBlocks(file, src, ext);
    checkRetryLoop(file, src);
    checkCheckThenAct(file, src);
    checkBooleanSuspicious(file, src, ext);
  }
  checkNetworkTimeout(file, src, ext);
  checkNonAtomicWrite(file, src);
  checkDefaultAutoOn(file, src, ext);
  checkDaemonHeartbeat(file, src);
  checkDedupHint(file, src);
  collectConsts(file, src);
}

const MANUAL = `
Manual checklist (cannot be linted — answer in the PR description,
at minimum A1-A3, B7, B9, one line each):

A. Failure paths
   A1. Each catch: transient or permanent? Unclear => transient.
       Never delete / overwrite / log out / exit on an unclassified error.
   A2. Read failure must not persist empty/default over real data.
   A3. Failure is retried or lands in a visible record — not just a log.
   A4. Retries have backoff, a cap, and expiry.
   A5. Every network/download/subprocess call has a timeout;
       one stuck item must not block the batch.
   A6. If the daemon itself dies, who notices? (heartbeat + watcher)

B. Repeats and state
   B7. Running it twice (restart / retry / reconciliation rescan)
       must not notify or execute twice. What is the dedup key?
   B8. Reconciliation only processes changes after the last watermark;
       update/history rows are not new events.
   B9. For each state transition, list the events allowed to trigger it;
       everything else (any send, timeout, expiry) must not advance it.
   B10. Two processes/requests on the same login/quota/file:
       check-and-deduct is atomic; never trust caller-reported sizes.

C. External semantics
   C11. Every platform field/flag/return value: paste one real sample
       (real device / real response) proving your reading.
       Re-check booleans for inversion.
   C12. Identifiers may have multiple forms (number / LID / ...);
       matching covers all of them.
   C13. Each path/constant has exactly one definition source.
   C14. Default config must not act outward on its own. Default off.
`;

const USAGE = `Usage:
  code-check [paths...]        scan files/dirs (default: current dir)
  code-check --json [paths...] machine-readable output
  code-check --strict          warnings also fail (exit 1)
  code-check --no-manual       skip the manual checklist reminder
  code-check --self-test       run bundled fixture tests
  code-check ledger <cmd>      review-comment checklist reconciliation
                               (import/list/export/mark/check; see review-ledger.js)
  code-check tasks <cmd>       unclosed-dispatch reminders
                               (add/list/scan/chase/reassign/done; see task-ledger.js)
Exit: 1 = error findings (or warnings with --strict); 2 = usage error
(unknown flag, missing path, or zero files scanned).`;

function main(argv) {
  const args = argv.slice(2);
  // Checklist reconciliation lives in the same repo: `code-check ledger …`
  // (also installed standalone as `review-ledger`).
  if (args[0] === 'ledger') {
    return require('./review-ledger.js').main(
      [argv[0], argv[1], ...args.slice(1)]);
  }
  if (args[0] === 'tasks') {
    return require('./task-ledger.js').main(
      [argv[0], argv[1], ...args.slice(1)]);
  }
  const KNOWN = new Set(['--json', '--strict', '--no-manual', '--self-test', '--help', '-h']);
  const unknown = args.filter(a => a.startsWith('-') && !KNOWN.has(a));
  if (unknown.length) {
    console.error(`code-check: unknown argument(s): ${unknown.join(' ')}\n${USAGE}`);
    process.exit(2);
  }
  if (args.includes('--help') || args.includes('-h')) {
    console.log(USAGE);
    return;
  }
  if (args.includes('--self-test')) return selfTest();
  const json = args.includes('--json');
  const strict = args.includes('--strict');
  const noManual = args.includes('--no-manual');
  const targets = args.filter(a => !a.startsWith('-'));
  const { files, missing } = collectFiles(targets.length ? targets : ['.']);
  if (missing.length) {
    console.error(`code-check: path(s) not found: ${missing.join(' ')}`);
    process.exit(2);
  }
  if (files.length === 0) {
    console.error('code-check: 0 files scanned — nothing was checked; ' +
      'check the path (skipped dirs: ' + [...SKIP_DIRS].join(', ') + ')');
    process.exit(2);
  }
  files.forEach(scanFile);
  currentLines = [];
  reportConstDupes();

  const order = { error: 0, warn: 1, info: 2 };
  findings.sort((a, b) => order[a.sev] - order[b.sev] || a.file.localeCompare(b.file) || a.line - b.line);
  const counts = { error: 0, warn: 0, info: 0 };
  findings.forEach(f => counts[f.sev]++);

  if (json) {
    console.log(JSON.stringify({ files: files.length, counts, findings }, null, 2));
  } else {
    for (const f of findings) {
      console.log(`${f.sev.toUpperCase().padEnd(5)} [${f.item} ${f.rule}] ${f.file}:${f.line} ${f.msg}`);
      if (f.snippet) console.log(`      ${f.snippet}`);
    }
    console.log(`\ncode-check: ${files.length} files, ${counts.error} errors, ${counts.warn} warnings, ${counts.info} info`);
    if (!noManual) console.log(MANUAL);
  }
  if (counts.error > 0 || (strict && counts.warn > 0)) process.exit(1);
}

function selfTest() {
  const dir = path.join(__dirname, 'tests', 'fixtures');
  const { files, missing } = collectFiles([dir]); // explicit: fixtures not skipped
  files.forEach(scanFile);
  currentLines = [];
  reportConstDupes();
  // Exact findings as file:line:rule:severity (multiset: bad3.js:56 has
  // three default-auto-on errors on one line). Any new, moved, re-severitied
  // or vanished finding fails here, not just "rule mentioned somewhere".
  const tally = list => {
    const m = new Map();
    for (const x of list) m.set(x, (m.get(x) || 0) + 1);
    return m;
  };
  const got = tally(findings.map(f =>
    `${path.basename(f.file)}:${f.line}:${f.rule}:${f.sev}`));
  const expect = tally([
    'bad.js:3:constant-multi-define:warn',
    'bad.js:4:default-auto-on:error',
    'bad.js:9:empty-catch:warn',
    'bad.js:14:network-no-timeout:warn',
    'bad.js:15:log-only-catch:warn',
    'bad.js:23:destructive-in-catch:warn',
    'bad.js:33:persist-empty-on-error:error',
    'bad.js:35:write-no-atomic:warn',
    'bad.js:40:retry-no-cap:warn',
    'bad.js:41:network-no-timeout:warn',
    'bad.js:46:check-then-act:warn',
    'bad.js:52:boolean-suspicious:warn',
    'bad.js:53:boolean-suspicious:warn',
    'bad.py:7:network-no-timeout:warn',
    'bad.py:8:empty-catch:warn',
    'bad.py:15:swallowed-error:warn',
    'bad3.js:5:swallowed-error:warn',
    'bad3.js:11:swallowed-error:warn',
    // return {} / [] with no persist in sight: warn, not error
    'bad3.js:19:persist-empty-on-error:warn',
    'bad3.js:28:persist-empty-on-error:error',
    'bad3.js:31:write-no-atomic:warn',
    'bad3.js:38:empty-catch:warn',
    'bad3.js:38:persist-empty-on-error:error',
    'bad3.js:45:log-only-catch:warn',
    'bad3.js:51:network-no-timeout:warn',
    'bad3.js:56:default-auto-on:error',
    'bad3.js:56:default-auto-on:error',
    'bad3.js:56:default-auto-on:error',
    // container names: DEFAULT_CONFIG and defaultSettings are config too
    'bad3.js:60:default-auto-on:error',
    'bad3.js:61:default-auto-on:error',
    'bad3.js:66:persist-empty-on-error:warn',
    // persist then rethrow: downgraded error -> warn
    'bad3.js:75:persist-empty-on-error:warn',
    'config.json:1:default-auto-on:error',
    'config.yaml:1:default-auto-on:error',
    'config.yaml:2:default-auto-on:error',
    'good2.js:17:destructive-in-catch:info',
  ]);
  let fail = 0;
  const check = (ok, label) => {
    console.log(`${ok ? 'PASS' : 'FAIL'} ${label}`);
    if (!ok) fail++;
  };
  check(missing.length === 0 && files.length >= 7,
    `explicit fixtures path scanned (${files.length} files, not skipped)`);
  const exactDiffs = [];
  for (const k of new Set([...expect.keys(), ...got.keys()])) {
    if (expect.get(k) !== got.get(k)) {
      exactDiffs.push(`${k} expected x${expect.get(k) || 0} got x${got.get(k) || 0}`);
    }
  }
  check(exactDiffs.length === 0,
    `exact file:line:rule:severity findings (${findings.length})`);
  exactDiffs.forEach(d => console.log(`      ${d}`));
  // Suppression: IGNORED_LIMIT is defined in bad2.js (with
  // code-check-ignore constant-multi-define) and good2.js with different
  // values; the cross-file rule must honour the ignore comment.
  check(!findings.some(f => /IGNORED_LIMIT/.test(f.msg)),
    'code-check-ignore suppresses constant-multi-define');
  // severity counterexamples
  const boolAssign = findings.find(f => f.rule === 'boolean-suspicious' &&
    /assignment inside/.test(f.msg));
  check(boolAssign && boolAssign.sev === 'warn', 'boolean assignment is warn, not error');
  const destrInfo = findings.filter(f => path.basename(f.file) === 'good2.js' &&
    f.rule === 'destructive-in-catch');
  check(destrInfo.length === 1 && destrInfo[0].sev === 'info',
    'destructive cleanup + throw is info');
  for (const good of ['good.js', 'good2.js']) {
    const bad = findings.filter(f => path.basename(f.file) === good && f.sev !== 'info');
    check(bad.length === 0, `${good} has no error/warn findings (${bad.length})`);
    bad.forEach(f => console.log(`      ${f.rule} ${f.file}:${f.line} ${f.msg}`));
  }
  // CLI counterexamples: usage errors must exit 2, never look like a pass
  const { execFileSync } = require('child_process');
  const os = require('os');
  const runCli = (cliArgs) => {
    try {
      const out = execFileSync(process.execPath, [__filename, ...cliArgs],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      return { code: 0, out };
    } catch (e) {
      return { code: e.status, out: String(e.stdout || '') + String(e.stderr || '') };
    }
  };
  check(runCli(['--bogus-flag']).code === 2, 'unknown flag exits 2');
  check(runCli([path.join(dir, 'does-not-exist.js')]).code === 2, 'missing path exits 2');
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-check-empty-'));
  try {
    check(runCli([emptyDir]).code === 2, 'zero files scanned exits 2');
    // scanning the parent must skip fixtures (=> 0 files here), while the
    // explicit fixtures path above scanned them
    check(runCli([path.join(__dirname, 'tests')]).code === 2,
      'fixtures skipped when walking a parent dir');
    // --strict: warn-only file passes normally, fails under --strict;
    // an error file fails either way.
    const warnFile = path.join(emptyDir, 'warn-only.js');
    fs.writeFileSync(warnFile, 'try { x(); } ' + 'catch' + ' (e) {}\n');
    check(runCli(['--no-manual', warnFile]).code === 0,
      'warn-only file exits 0 without --strict');
    check(runCli(['--strict', '--no-manual', warnFile]).code === 1,
      'warn-only file exits 1 with --strict');
    const errFile = path.join(emptyDir, 'error.js');
    fs.writeFileSync(errFile, 'const config = { autoReply: true };\n');
    check(runCli(['--no-manual', errFile]).code === 1,
      'error file exits 1 without --strict');
    // Suppression via CLI: ignore comment on the line silences the rule,
    // and only that rule.
    const suppFile = path.join(emptyDir, 'suppressed.js');
    fs.writeFileSync(suppFile,
      'const config = { autoReply: true }; // code-check-ignore default-auto-on fixture\n' +
      'try { x(); } ' + 'catch' + ' (e) {}\n');
    const supp = runCli(['--json', suppFile]);
    check(supp.code === 0 && !/default-auto-on/.test(supp.out) &&
      /empty-catch/.test(supp.out),
      'code-check-ignore silences only the named rule');
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }
  console.log(fail ? `\nself-test: ${fail} failures` : '\nself-test: all pass');
  process.exit(fail ? 1 : 0);
}

if (require.main === module) main(process.argv);
