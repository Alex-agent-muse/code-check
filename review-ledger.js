#!/usr/bin/env node
// review-ledger — checklist reconciliation for review comments.
//
// Why: review items get lost between "reviewer said it" and "fix task
// dispatched", and nobody reconciles item-by-item before the PR goes up.
// A lint cannot fix that; a ledger can. Import the review text, it splits
// into numbered items; export the pending list into the dispatch brief;
// mark each item done (with evidence) or wontfix (with a reason);
// `check` fails while anything is still pending, so it can gate the
// "ready for re-review / merge" step.
//
// Usage:
//   code-check ledger import <file|-> [--file <ledger>] [--source <label>]
//   code-check ledger add "<text>" [--file <ledger>]
//   code-check ledger list [--status pending|done|wontfix] [--json]
//   code-check ledger export [--format md|text|json]   # dispatch checklist
//   code-check ledger mark <id> done|wontfix|pending [--evidence <url|text>] [--note <text>]
//   code-check ledger check [--require-evidence]       # exit 1 if pending
//   code-check ledger status
//   review-ledger <same commands>                      # standalone bin
//
// Ledger file: --file, else $REVIEW_LEDGER, else ./.review-ledger.json
// Exit: 0 ok / check clean; 1 check found pending (or missing evidence);
// 2 usage error (unknown flag/command, missing input, empty ledger) —
// a check that reconciled nothing must never look like a clean pass.

'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const STATUSES = ['pending', 'done', 'wontfix'];

function fail(msg) {
  console.error(`review-ledger: ${msg}`);
  process.exit(2);
}

function ledgerPath(opts) {
  return opts.file || process.env.REVIEW_LEDGER ||
    path.join(process.cwd(), '.review-ledger.json');
}

function loadLedger(file, { create = false } = {}) {
  if (!fs.existsSync(file)) {
    if (create) return { version: 1, nextId: 1, items: [] };
    fail(`ledger not found: ${file} (import review text first)`);
  }
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    fail(`cannot read ledger ${file}: ${e.message}`);
  }
  let data;
  try {
    data = JSON.parse(raw.replace(/^﻿/, ''));
  } catch (e) {
    // A corrupt ledger is not an empty ledger: refuse, never overwrite.
    fail(`ledger ${file} is not valid JSON (${e.message}); fix or move it aside, not overwriting`);
  }
  if (!data || !Array.isArray(data.items) || typeof data.nextId !== 'number') {
    fail(`ledger ${file} has unexpected shape; not overwriting`);
  }
  return data;
}

function saveLedger(file, data) {
  // Atomic write: tmp in same dir + rename, so a killed process cannot
  // leave a half-written ledger behind.
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.review-ledger.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

function hashText(text) {
  return crypto.createHash('sha256')
    .update(text.replace(/\s+/g, ' ').trim().toLowerCase())
    .digest('hex').slice(0, 16);
}

// ------------------------------------------------------------- splitting
// Review text shapes seen in the wild:
//   【二、你说并入、但代码里没有的两条】   <- section heading
//   1. fetch 同名方法误报：...              <- numbered item
//   M1（高）catch 里的日志文字...           <- labelled item
//   - 路径不存在静默通过                    <- bullet item
//        continuation lines, indented or plain, belong to the item above
//   a) sub-point                            <- sub item, own ledger entry
const HEADING_RE = /^\s*(?:#{1,6}\s+|【[^】]*】\s*$|━+.*━+\s*$)/;
const LABEL_RE = /^\s*([A-Z]\d{1,2}(?:[a-z])?)\b\s*(?:[（(]([^）)]*)[）)])?\s*[：:.、]?\s*(.*)$/;
const NUMBER_RE = /^\s*(?:第)?(\d{1,3})\s*[.、)：)]\s*(.+)$/;
const SUB_RE = /^\s*([a-z])\)\s+(.+)$/;
const BULLET_RE = /^\s*[-*•]\s+(.+)$/;
const DONE_SECTION_RE = /已确认修好|已修好|确认已修|already fixed|confirmed fixed/i;

function severityOf(text) {
  if (/阻塞|（高）|\(high\)|\bP0\b|error 级/i.test(text)) return 'high';
  if (/（中）|\(medium\)|\bP1\b/i.test(text)) return 'medium';
  if (/（低）|\(low\)|不挡合并|non-blocking/i.test(text)) return 'low';
  return null;
}

function splitReview(text) {
  const items = [];
  let section = null;
  let current = null;
  const push = () => { if (current) items.push(current); current = null; };
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+$/, '');
    if (!line.trim()) { continue; }
    if (HEADING_RE.test(line)) {
      push();
      section = line.trim().replace(/^#{1,6}\s+/, '').replace(/^【|】$/g, '');
      continue;
    }
    let m;
    if ((m = line.match(LABEL_RE)) && m[3] && /[^\d\s]/.test(m[3])) {
      push();
      current = { label: m[1], section, sevHint: m[2] || '', text: m[3].trim() };
    } else if ((m = line.match(NUMBER_RE))) {
      push();
      current = { label: m[1], section, text: m[2].trim() };
    } else if ((m = line.match(SUB_RE))) {
      push();
      current = { label: m[1], section, text: m[2].trim() };
    } else if ((m = line.match(BULLET_RE))) {
      push();
      current = { label: null, section, text: m[1].trim() };
    } else if (current) {
      // Continuation of the item above (examples, suggested fixes...).
      if (current.text.length < 600) current.text += ' ' + line.trim();
    }
    // Plain paragraphs before the first item (intro, caveats) are ignored.
  }
  push();
  return items
    .map(it => ({
      ...it,
      text: it.text.replace(/\s+/g, ' ').slice(0, 600),
      severity: (/高|high/i.test(it.sevHint || '') ? 'high'
        : /中|medium/i.test(it.sevHint || '') ? 'medium'
        : /低|low/i.test(it.sevHint || '') ? 'low' : null) ||
        severityOf(it.text) || severityOf(it.section || ''),
      status: DONE_SECTION_RE.test(it.section || '') ? 'done' : 'pending',
    }))
    .filter(it => it.text.length >= 4);
}

// ------------------------------------------------------------- commands
function importText(file, text, source) {
  const parsed = splitReview(text);
  if (parsed.length === 0) {
    fail('no review items found in input (expected numbered / labelled / bullet lines); nothing imported');
  }
  const data = loadLedger(file, { create: true });
  const seen = new Set(data.items.map(it => it.hash));
  let added = 0, skipped = 0;
  for (const p of parsed) {
    const hash = hashText(p.text);
    if (seen.has(hash)) { skipped++; continue; } // re-import is idempotent
    seen.add(hash);
    data.items.push({
      id: `R${data.nextId++}`,
      label: p.label, section: p.section, severity: p.severity,
      text: p.text, status: p.status,
      evidence: p.status === 'done' ? 'review text: confirmed fixed' : null,
      note: null,
      source: source || null, hash,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    added++;
  }
  saveLedger(file, data);
  const pending = data.items.filter(it => it.status === 'pending').length;
  console.log(`imported ${added} item(s), skipped ${skipped} duplicate(s); ` +
    `ledger ${file}: ${data.items.length} total, ${pending} pending`);
}

function counts(data) {
  const c = { pending: 0, done: 0, wontfix: 0 };
  data.items.forEach(it => c[it.status]++);
  return c;
}

function fmtItem(it) {
  const label = it.label ? ` [${it.label}]` : '';
  const sev = it.severity ? ` (${it.severity})` : '';
  const ev = it.evidence ? ` — evidence: ${it.evidence}` : '';
  const note = it.note ? ` — ${it.note}` : '';
  return `${it.id}${label}${sev} ${it.text}${ev}${note}`;
}

function cmdList(file, opts) {
  const data = loadLedger(file);
  let items = data.items;
  if (opts.status) {
    if (!STATUSES.includes(opts.status)) fail(`--status must be one of ${STATUSES.join('|')}`);
    items = items.filter(it => it.status === opts.status);
  }
  if (opts.json) { console.log(JSON.stringify(items, null, 2)); return; }
  if (!items.length) { console.log('(no items)'); return; }
  let lastSection;
  for (const it of items) {
    if (it.section !== lastSection) {
      lastSection = it.section;
      if (it.section) console.log(`\n## ${it.section}`);
    }
    const box = it.status === 'done' ? '[x]' : it.status === 'wontfix' ? '[-]' : '[ ]';
    console.log(`${box} ${fmtItem(it)}`);
  }
  const c = counts(data);
  console.log(`\n${data.items.length} total: ${c.pending} pending, ${c.done} done, ${c.wontfix} wontfix`);
}

function cmdExport(file, opts) {
  const data = loadLedger(file);
  if (!data.items.length) fail('ledger is empty; nothing to export');
  const format = opts.format || 'md';
  if (format === 'json') { console.log(JSON.stringify(data.items, null, 2)); return; }
  if (!['md', 'text'].includes(format)) fail('--format must be md|text|json');
  const pending = data.items.filter(it => it.status === 'pending');
  const settled = data.items.filter(it => it.status !== 'pending');
  const lines = [];
  lines.push(format === 'md' ? '## Review ledger — pending items (fix every one, or mark wontfix with a reason)'
    : 'Review ledger — pending items:');
  if (!pending.length) lines.push('(none — all reconciled)');
  let lastSection;
  for (const it of pending) {
    if (it.section !== lastSection) {
      lastSection = it.section;
      if (it.section) lines.push(format === 'md' ? `\n### ${it.section}` : `\n[${it.section}]`);
    }
    lines.push(`${format === 'md' ? '- [ ]' : '-'} ${fmtItem(it)}`);
  }
  if (settled.length) {
    lines.push(format === 'md' ? '\n## Already settled' : '\nAlready settled:');
    for (const it of settled) {
      lines.push(`${format === 'md' ? (it.status === 'done' ? '- [x]' : '- [-]') : '-'} ${fmtItem(it)}`);
    }
  }
  lines.push(`\nReconcile before PR/re-review: mark each item done with evidence ` +
    `(commit/PR/test) or wontfix with a reason; \`review-ledger check\` must pass.`);
  console.log(lines.join('\n'));
}

function cmdMark(file, id, status, opts) {
  if (!id || !STATUSES.includes(status || '')) {
    fail(`usage: mark <id> ${STATUSES.join('|')} [--evidence <url|text>] [--note <text>]`);
  }
  if (status === 'wontfix' && !opts.note) {
    fail('wontfix requires --note "<reason>" — an unexplained skip is how items get lost');
  }
  const data = loadLedger(file);
  const it = data.items.find(x => x.id === id || x.label === id);
  if (!it) fail(`no item ${id} in ledger (ids look like R1, R2, ...)`);
  it.status = status;
  if (opts.evidence) it.evidence = opts.evidence;
  if (opts.note) it.note = opts.note;
  it.updatedAt = new Date().toISOString();
  saveLedger(file, data);
  if (status === 'done' && !it.evidence) {
    console.error(`warning: ${it.id} marked done without evidence; ` +
      'add --evidence <commit/PR/test> so re-review can verify it');
  }
  console.log(`${fmtItem(it)} -> ${status}`);
}

function cmdCheck(file, opts) {
  const data = loadLedger(file);
  if (!data.items.length) {
    fail('ledger is empty — nothing was reconciled; import the review text first');
  }
  const pending = data.items.filter(it => it.status === 'pending');
  const noEvidence = opts.requireEvidence
    ? data.items.filter(it => it.status === 'done' && !it.evidence) : [];
  if (pending.length || noEvidence.length) {
    if (pending.length) {
      console.error(`review-ledger check: ${pending.length} pending item(s) not reconciled:`);
      pending.forEach(it => console.error(`  [ ] ${fmtItem(it)}`));
    }
    if (noEvidence.length) {
      console.error(`review-ledger check: ${noEvidence.length} done item(s) without evidence:`);
      noEvidence.forEach(it => console.error(`  [x] ${fmtItem(it)}`));
    }
    process.exit(1);
  }
  const c = counts(data);
  console.log(`review-ledger check: clean (${c.done} done, ${c.wontfix} wontfix, 0 pending)`);
}

const LEDGER_USAGE = `Usage:
  review-ledger import <file|-> [--source <label>] [--file <ledger>]
  review-ledger add "<text>" [--file <ledger>]
  review-ledger list [--status pending|done|wontfix] [--json] [--file <ledger>]
  review-ledger export [--format md|text|json] [--file <ledger>]
  review-ledger mark <id> done|wontfix|pending [--evidence <url|text>] [--note <text>] [--file <ledger>]
  review-ledger check [--require-evidence] [--file <ledger>]
  review-ledger status [--file <ledger>]
  review-ledger --self-test
Ledger: --file, else $REVIEW_LEDGER, else ./.review-ledger.json
Exit: 0 ok/check clean; 1 check found pending; 2 usage error or empty ledger.`;

function parseOpts(args) {
  const opts = {}; const pos = [];
  const VALUE_FLAGS = { '--file': 'file', '--source': 'source', '--status': 'status',
    '--format': 'format', '--evidence': 'evidence', '--note': 'note' };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (VALUE_FLAGS[a]) {
      if (i + 1 >= args.length) fail(`${a} needs a value`);
      opts[VALUE_FLAGS[a]] = args[++i];
    } else if (a === '--json') opts.json = true;
    else if (a === '--require-evidence') opts.requireEvidence = true;
    else if (a.startsWith('-') && a !== '-') fail(`unknown argument: ${a}\n${LEDGER_USAGE}`);
    else pos.push(a);
  }
  return { opts, pos };
}

function main(argv) {
  const args = argv.slice(2);
  if (!args.length || args[0] === '--help' || args[0] === '-h') {
    console.log(LEDGER_USAGE);
    if (!args.length) process.exit(2);
    return;
  }
  if (args[0] === '--self-test') return selfTest();
  const [cmd, ...rest] = args;
  const { opts, pos } = parseOpts(rest);
  const file = ledgerPath(opts);
  switch (cmd) {
    case 'import': {
      if (pos.length !== 1) fail('usage: import <file|->');
      let text;
      if (pos[0] === '-') text = fs.readFileSync(0, 'utf8');
      else {
        if (!fs.existsSync(pos[0])) fail(`input not found: ${pos[0]}`);
        text = fs.readFileSync(pos[0], 'utf8');
      }
      importText(file, text, opts.source);
      break;
    }
    case 'add': {
      if (!pos.length) fail('usage: add "<text>"');
      importText(file, `- ${pos.join(' ')}`, opts.source);
      break;
    }
    case 'list': cmdList(file, opts); break;
    case 'export': cmdExport(file, opts); break;
    case 'mark': cmdMark(file, pos[0], pos[1], opts); break;
    case 'check': cmdCheck(file, opts); break;
    case 'status': {
      const data = loadLedger(file);
      const c = counts(data);
      console.log(`${file}: ${data.items.length} total, ${c.pending} pending, ` +
        `${c.done} done, ${c.wontfix} wontfix`);
      break;
    }
    default: fail(`unknown command: ${cmd}\n${LEDGER_USAGE}`);
  }
}

// ------------------------------------------------------------- self-test
function selfTest() {
  const os = require('os');
  let failCount = 0;
  const check = (cond, name) => {
    console.log(`${cond ? 'ok' : 'FAIL'} - ${name}`);
    if (!cond) failCount++;
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-ledger-test-'));
  const ledger = path.join(dir, 'ledger.json');
  const { spawnSync } = require('child_process');
  const run = (cliArgs, input) => {
    const r = spawnSync(process.execPath, [__filename, ...cliArgs],
      { encoding: 'utf8', input });
    return { code: r.status, out: String(r.stdout || '') + String(r.stderr || '') };
  };
  try {
    const review = [
      '复审结论：还差一轮。说明段落不该成为条目。',
      '【一、已确认修好】',
      '- 未知参数 exit 2',
      '【二、没改的两条】',
      '1. fetch 同名方法误报：git.fetch() 仍然报',
      '   建议排除前面是 . 的情况',
      '2. constant-multi-define 抑制注释不生效',
      '【三、合并前修】',
      'M1（高）persist-empty 误报 return [] 无落盘报 error',
      'a) 子项也要单独记账',
    ].join('\n');
    const input = path.join(dir, 'review.txt');
    fs.writeFileSync(input, review);
    let r = run(['import', input, '--file', ledger, '--source', 'test']);
    check(r.code === 0 && /imported 5/.test(r.out), `import splits 5 items (${r.out.trim()})`);
    r = run(['import', input, '--file', ledger]);
    check(r.code === 0 && /imported 0/.test(r.out) && /skipped 5/.test(r.out),
      're-import is idempotent (dedup by hash)');
    r = run(['list', '--file', ledger, '--json']);
    const items = JSON.parse(r.out);
    check(items.length === 5 && items[0].status === 'done' &&
      items.filter(i => i.status === 'pending').length === 4,
      'confirmed-fixed section imports as done, rest pending');
    check(items.some(i => i.label === 'M1' && i.severity === 'high'),
      'label and severity parsed');
    r = run(['check', '--file', ledger]);
    check(r.code === 1 && /4 pending/.test(r.out), 'check fails while pending remain');
    r = run(['export', '--file', ledger]);
    check(r.code === 0 && /- \[ \] R2/.test(r.out) && /Already settled/.test(r.out),
      'export is a dispatch checklist with pending first');
    r = run(['mark', 'R2', 'wontfix', '--file', ledger]);
    check(r.code === 2, 'wontfix without reason is a usage error');
    r = run(['mark', 'R2', 'done', '--evidence', 'commit abc123', '--file', ledger]);
    check(r.code === 0, 'mark done with evidence');
    r = run(['mark', 'R3', 'done', '--file', ledger]);
    check(r.code === 0 && /without evidence/.test(r.out), 'done without evidence warns');
    r = run(['check', '--require-evidence', '--file', ledger]);
    check(r.code === 1 && /without evidence/.test(r.out),
      'check --require-evidence catches unverifiable done');
    for (const id of ['R4', 'R5']) {
      run(['mark', id, 'wontfix', '--note', 'accepted risk, documented', '--file', ledger]);
    }
    run(['mark', 'R3', 'done', '--evidence', 'PR #1 test', '--file', ledger]);
    r = run(['check', '--require-evidence', '--file', ledger]);
    check(r.code === 0 && /clean/.test(r.out), 'check passes when all reconciled');
    r = run(['check', '--file', path.join(dir, 'missing.json')]);
    check(r.code === 2, 'check on missing ledger exits 2, not a clean pass');
    const empty = path.join(dir, 'empty.json');
    fs.writeFileSync(empty, JSON.stringify({ version: 1, nextId: 1, items: [] }));
    r = run(['check', '--file', empty]);
    check(r.code === 2, 'check on empty ledger exits 2');
    r = run(['import', path.join(dir, 'nope.txt'), '--file', ledger]);
    check(r.code === 2, 'import missing input exits 2');
    r = run(['list', '--bogus', '--file', ledger]);
    check(r.code === 2, 'unknown flag exits 2');
    r = run(['mark', 'R99', 'done', '--file', ledger]);
    check(r.code === 2, 'mark unknown id exits 2');
    const corrupt = path.join(dir, 'corrupt.json');
    fs.writeFileSync(corrupt, '{not json');
    r = run(['import', input, '--file', corrupt]);
    check(r.code === 2 && fs.readFileSync(corrupt, 'utf8') === '{not json',
      'corrupt ledger refused, never overwritten');
    r = run(['add', '手动加一条', '--file', ledger]);
    check(r.code === 0 && /imported 1/.test(r.out), 'add single item');
    r = run(['import', '-', '--file', ledger], '- stdin 导入一条\n');
    check(r.code === 0 && /imported 1/.test(r.out), 'import from stdin');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(failCount ? `\nself-test: ${failCount} failures` : '\nself-test: all pass');
  process.exit(failCount ? 1 : 0);
}

if (require.main === module) main(process.argv);
module.exports = { main, splitReview };
