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
// Exit code: 1 if any error-level finding (or any warning with --strict).

'use strict';
const fs = require('fs');
const path = require('path');

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'data', 'dist', 'build', 'vendor',
  '__pycache__', '.venv', 'venv', 'coverage', '.next', 'target',
]);
const EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.py', '.sh']);

// ---------------------------------------------------------------- findings
const findings = [];
let currentLines = []; // lines of the file being scanned, for ignore comments
function report(sev, rule, item, file, line, msg, snippet) {
  // Suppression: `// code-check-ignore` (optionally + rule id) on the same
  // or preceding line. Use it with a reason; it is the documented-decision
  // escape hatch, not a silencer for real findings.
  for (const ln of [currentLines[line - 1], currentLines[line - 2]]) {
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
function stripComments(code) {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, blank)
    .replace(/(^|[^:])(\/\/.*)$/gm, (m, pre, rest) => pre + blank(rest))
    .replace(/#.*$/gm, blank);
}
function stripStrings(code) {
  return code
    .replace(/'(?:[^'\\\n]|\\.)*'/g, blank)
    .replace(/"(?:[^"\\\n]|\\.)*"/g, blank)
    .replace(/`(?:[^`\\]|\\.)*`/g, blank);
}

// ------------------------------------------------------------------- rules
// Each rule: id, checklist item, severity, check(file, src, ext)

const DESTRUCTIVE = /\b(rmSync|rmdirSync|unlinkSync|unlink|rmdir|process\.exit|logout|signOut|destroy|dropTable|truncate|DELETE\s+FROM)\b|\brm\s+-rf\b/;
const LOG_ONLY = /^\s*(console\.(log|warn|error|info|debug)|logger\.\w+|log\.\w+|print|echo)\s*\(/;
const RECOVERS = /\b(throw|return|notify|enqueue|retry|schedule|record|persist|save|write|append|push|setTimeout|alert|report|dead.?letter)\b/i;

function checkCatchBlocks(file, src) {
  const re = /\bcatch\s*(\([^)]*\))?\s*\{/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const open = src.indexOf('{', m.index);
    const blk = braceBlock(src, open);
    if (!blk) continue;
    const line = lineOf(src, m.index);
    const body = stripComments(blk.body).trim();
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
      continue;
    }
    // A3: log-only catch — nobody is told, nothing is retried or recorded
    const stmts = body.split(';').map(s => s.trim()).filter(Boolean);
    if (stmts.length > 0 && stmts.every(s => LOG_ONLY.test(s)) && !RECOVERS.test(body)) {
      report('warn', 'log-only-catch', 'A3', file, line,
        'catch only logs: failure must be retried or land in a visible record, not just a log line', snip);
    }
    // A1: destructive action on an unclassified error. If you cannot tell
    // transient from permanent, treat as transient: never delete / log out /
    // exit the process on a guess.
    if (DESTRUCTIVE.test(body)) {
      report('warn', 'destructive-in-catch', 'A1', file, line,
        'destructive action in catch (delete/exit/logout): is this error proven permanent, not transient?', snip);
    }
    // A2: read failure persisted back as empty/default, wiping real data
    if (/=\s*(null|\[\]|\{\}|''|"")\s*;/.test(body) &&
        /\b(writeFile\w*|persist\w*|save\w*|store\w*|flush\w*|setItem)\b/.test(body)) {
      report('error', 'persist-empty-on-error', 'A2', file, line,
        'catch assigns empty/default and persists it: read failure is not empty data; this can wipe the original', snip);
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
    } else if (body.length > 0 && body.every(s => /^(print|logging\.\w+|logger\.\w+)\s*\(/.test(s))) {
      report('warn', 'log-only-catch', 'A3', file, i + 1,
        'except only logs: retry it or record it visibly', lines[i]);
    }
    if (body.some(s => /\b(os\.remove|shutil\.rmtree|sys\.exit|os\._exit)\b/.test(s))) {
      report('warn', 'destructive-in-catch', 'A1', file, i + 1,
        'destructive action in except: is this error proven permanent, not transient?', lines[i]);
    }
  }
}

function checkNetworkTimeout(file, src, ext) {
  if (ext === '.py') {
    const re = /\b(requests\.(get|post|put|delete|head|request)|urlopen)\s*\(/g;
    let m;
    while ((m = re.exec(src)) !== null) {
      const window = src.slice(m.index, m.index + 400);
      const close = window.indexOf(')');
      const call = close >= 0 ? window.slice(0, close) : window;
      if (!/timeout\s*=/.test(call)) {
        report('warn', 'network-no-timeout', 'A5', file, lineOf(src, m.index),
          `${m[1]} without timeout=: one hung call blocks the whole batch`, lineText(src, m.index));
      }
    }
    return;
  }
  // fetch(...) with no AbortSignal / timeout option nearby
  const re = /\bfetch\s*\(/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const window = src.slice(m.index, m.index + 600);
    if (!/signal|AbortController|AbortSignal|timeout/i.test(window)) {
      report('warn', 'network-no-timeout', 'A5', file, lineOf(src, m.index),
        'fetch() with no signal/timeout nearby: one hung call blocks the whole batch', lineText(src, m.index));
    }
  }
  // axios / http.request style
  const re2 = /\b(axios\.(get|post|put|delete|request)|https?\.(get|request))\s*\(/g;
  while ((m = re2.exec(src)) !== null) {
    const window = src.slice(m.index, m.index + 600);
    if (!/timeout/i.test(window)) {
      report('warn', 'network-no-timeout', 'A5', file, lineOf(src, m.index),
        `${m[1]} with no timeout nearby`, lineText(src, m.index));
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

function checkDefaultAutoOn(file, src) {
  // Defaults must not act outward on their own (auto-reply/send/post on).
  // Strip comments and string literals first so docs/log lines mentioning
  // the flag do not match. `x.autoReply = true` (explicit runtime opt-in)
  // is not a default; only object-literal `autoReply: true` counts, and it
  // is an error only in a config/defaults/options object.
  const clean = stripStrings(stripComments(src));
  const re = /\b(auto_?reply|auto_?send|auto_?post|auto_?approve|auto_?respond)\s*:\s*true/gi;
  let m;
  while ((m = re.exec(clean)) !== null) {
    const before = clean.slice(Math.max(0, m.index - 200), m.index);
    const inConfig = /\b(config|defaults?|options|settings)\b[^}]*$/i.test(before);
    report(inConfig ? 'error' : 'warn', 'default-auto-on', 'C14', file, lineOf(clean, m.index),
      `${m[1]}: true in ${inConfig ? 'a config/defaults object' : 'an object literal'}: outward-acting features must default off, opt-in explicitly`,
      lineText(src, m.index));
  }
}

function checkBooleanSuspicious(file, src) {
  const lines = src.split('\n');
  lines.forEach((ln, i) => {
    const code = stripStrings(stripComments(ln));
    // assignment inside condition: if (x = y)
    if (/\b(if|while)\s*\(\s*[\w.$[\]]+\s*=[^=]/.test(code)) {
      report('error', 'boolean-suspicious', 'C11', file, i + 1,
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
    const sev = values.size > 1 ? 'warn' : 'info';
    const where = defs.map(d => `${d.file}:${d.line}`).join(', ');
    report(sev, 'constant-multi-define', 'C13', defs[0].file, defs[0].line,
      `${name} defined ${defs.length}x (${where})${values.size > 1 ? ' with DIFFERENT values' : ''}: one definition source only`, '');
  }
}

// ------------------------------------------------------------------ driver
function collectFiles(targets) {
  const out = [];
  const walk = (p) => {
    let st;
    try { st = fs.statSync(p); } catch { return; }
    if (st.isDirectory()) {
      if (SKIP_DIRS.has(path.basename(p))) return;
      for (const e of fs.readdirSync(p)) walk(path.join(p, e));
    } else if (EXTS.has(path.extname(p))) {
      out.push(p);
    }
  };
  targets.forEach(walk);
  return out;
}

function scanFile(file) {
  let src;
  try { src = fs.readFileSync(file, 'utf8'); } catch { return; }
  currentLines = src.split('\n');
  const ext = path.extname(file);
  if (ext === '.py') {
    checkPythonExcept(file, src);
  } else if (ext !== '.sh') {
    checkCatchBlocks(file, src);
    checkRetryLoop(file, src);
    checkCheckThenAct(file, src);
    checkBooleanSuspicious(file, src);
  }
  checkNetworkTimeout(file, src, ext);
  checkNonAtomicWrite(file, src);
  checkDefaultAutoOn(file, src);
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

function main(argv) {
  const args = argv.slice(2);
  if (args.includes('--self-test')) return selfTest();
  const json = args.includes('--json');
  const strict = args.includes('--strict');
  const noManual = args.includes('--no-manual');
  const targets = args.filter(a => !a.startsWith('--'));
  const files = collectFiles(targets.length ? targets : ['.']);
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
  const files = collectFiles([dir]);
  files.forEach(scanFile);
  currentLines = [];
  reportConstDupes();
  const got = new Set(findings.map(f => `${path.basename(f.file)}:${f.rule}`));
  const expect = [
    ['bad.js', 'empty-catch'], ['bad.js', 'log-only-catch'],
    ['bad.js', 'destructive-in-catch'], ['bad.js', 'persist-empty-on-error'],
    ['bad.js', 'network-no-timeout'], ['bad.js', 'retry-no-cap'],
    ['bad.js', 'write-no-atomic'], ['bad.js', 'check-then-act'],
    ['bad.js', 'default-auto-on'], ['bad.js', 'boolean-suspicious'],
    ['bad.py', 'empty-catch'], ['bad.py', 'network-no-timeout'],
    ['bad.js', 'constant-multi-define'],
  ];
  let fail = 0;
  for (const [f, r] of expect) {
    const ok = got.has(`${f}:${r}`);
    console.log(`${ok ? 'PASS' : 'FAIL'} detects ${r} in ${f}`);
    if (!ok) fail++;
  }
  const goodFindings = findings.filter(f => path.basename(f.file) === 'good.js' && f.sev !== 'info');
  console.log(`${goodFindings.length === 0 ? 'PASS' : 'FAIL'} good.js has no error/warn findings (${goodFindings.length})`);
  goodFindings.forEach(f => console.log(`      ${f.rule} ${f.file}:${f.line} ${f.msg}`));
  if (goodFindings.length) fail++;
  console.log(fail ? `\nself-test: ${fail} failures` : '\nself-test: all pass');
  process.exit(fail ? 1 : 0);
}

if (require.main === module) main(process.argv);
