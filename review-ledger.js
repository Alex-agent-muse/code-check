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
//                                      [--confirmed-done]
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
    data = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (e) {
    // A corrupt ledger is not an empty ledger: refuse, never overwrite.
    fail(`ledger ${file} is not valid JSON (${e.message}); fix or move it aside, not overwriting`);
  }
  if (!data || !Array.isArray(data.items) || typeof data.nextId !== 'number') {
    fail(`ledger ${file} has unexpected shape; not overwriting`);
  }
  for (const it of data.items) {
    if (!it || !STATUSES.includes(it.status)) {
      fail(`ledger ${file} item ${it && it.id ? it.id : '(no id)'} has invalid status ` +
        `${JSON.stringify(it && it.status)} (expected ${STATUSES.join('|')}); not overwriting`);
    }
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
// Only a heading that *starts* with the confirmed-fixed phrase counts
// (after an optional enumeration like 一、/1.): a heading merely
// mentioning it — "合并前修（已确认修好除外）", "Not confirmed fixed" —
// is not a confirmed-fixed section, and looser phrases ("已修好")
// do not count either.
const DONE_SECTION_RE = /^(?:[一二三四五六七八九十]+、|\d+\s*[.、)：)]\s*|[A-Za-z]\s*[.、)]\s*)?(?:已确认修好|confirmed fixed\b)/i;
// Ledger ids are R<digits>; a review label in that namespace (R1, R2…)
// would collide with a generated id now or later, making `mark R1`
// ambiguous. Reject it at import instead of silently shadowing.
const RESERVED_LABEL_RE = /^R\d+$/;

function severityOf(text) {
  if (/阻塞|（高）|\(high\)|\bP0\b|error 级/i.test(text)) return 'high';
  if (/（中）|\(medium\)|\bP1\b/i.test(text)) return 'medium';
  if (/（低）|\(low\)|不挡合并|non-blocking/i.test(text)) return 'low';
  return null;
}

function splitReview(text, { confirmedDone = false } = {}) {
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
      // L1: a "confirmed fixed" heading is reviewer prose, not proof.
      // Import everything pending unless the caller explicitly opts in
      // with --confirmed-done.
      status: confirmedDone && DONE_SECTION_RE.test((it.section || '').trim()) ? 'done' : 'pending',
    }))
    .filter(it => it.text.length >= 4);
}

// ------------------------------------------------------------- commands
function importText(file, text, source, opts = {}) {
  const parsed = splitReview(text, { confirmedDone: !!opts.confirmedDone });
  if (parsed.length === 0) {
    fail('no review items found in input (expected numbered / labelled / bullet lines); nothing imported');
  }
  const reserved = parsed.filter(p => p.label && RESERVED_LABEL_RE.test(p.label));
  if (reserved.length) {
    fail(`review label(s) ${reserved.map(p => p.label).join(', ')} collide with ` +
      `ledger R-ids (R<digits> is reserved); rename the label(s) in the review ` +
      `text (e.g. use another prefix) and re-import; nothing imported`);
  }
  const data = loadLedger(file, { create: true });
  const existingReserved = data.items.filter(it => it.label && RESERVED_LABEL_RE.test(it.label));
  if (existingReserved.length) {
    fail(`ledger item(s) ${existingReserved.map(it => `${it.id} [${it.label}]`).join(', ')} ` +
      `have label(s) colliding with ledger R-ids; rename the label in ${file} ` +
      `before importing; nothing imported`);
  }
  const byHash = new Map(data.items.map(it => [it.hash, it]));
  const batchSeen = new Set();
  let added = 0, skipped = 0, reopened = 0;
  for (const p of parsed) {
    const hash = hashText(p.text);
    if (batchSeen.has(hash)) { skipped++; continue; }
    batchSeen.add(hash);
    const existing = byHash.get(hash);
    if (existing) {
      if (p.status === 'done') {
        // Explicit --confirmed-done is the only import path that settles.
        if (existing.status !== 'done') {
          existing.status = 'done';
          existing.evidence = 'review text: confirmed fixed (--confirmed-done)';
          existing.note = null;
          existing.updatedAt = new Date().toISOString();
          console.log(`confirmed done ${existing.id}: ${existing.text}`);
        } else skipped++;
      } else if (existing.status === 'done' || existing.status === 'wontfix') {
        // L3: the same comment coming back means the earlier settlement
        // did not hold. Reopen loudly instead of deduping it away.
        const was = existing.status;
        existing.status = 'pending';
        existing.evidence = null;
        existing.note = null;
        existing.source = source || existing.source;
        existing.updatedAt = new Date().toISOString();
        reopened++;
        console.log(`reopened ${existing.id} (was ${was}): ${existing.text}`);
      } else skipped++; // already pending: re-import stays idempotent
      continue;
    }
    const item = {
      id: `R${data.nextId++}`,
      label: p.label, section: p.section, severity: p.severity,
      text: p.text, status: p.status,
      evidence: p.status === 'done' ? 'review text: confirmed fixed (--confirmed-done)' : null,
      note: null,
      source: source || null, hash,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    data.items.push(item);
    byHash.set(hash, item);
    added++;
    if (item.status === 'done') {
      // --confirmed-done settles without a mark command, so say which
      // items it settled; a silent done is how items get lost.
      console.log(`confirmed done ${item.id}: ${item.text}`);
    }
  }
  saveLedger(file, data);
  const pending = data.items.filter(it => it.status === 'pending').length;
  console.log(`imported ${added} item(s), skipped ${skipped} duplicate(s), ` +
    `reopened ${reopened}; ledger ${file}: ${data.items.length} total, ${pending} pending`);
}

function counts(data) {
  const c = { pending: 0, done: 0, wontfix: 0 };
  data.items.forEach(it => { if (c[it.status] !== undefined) c[it.status]++; });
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
  const pending = data.items.filter(it => it.status !== 'done' && it.status !== 'wontfix');
  const settled = data.items.filter(it => it.status === 'done' || it.status === 'wontfix');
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
  if (status === 'done' && !(opts.evidence && opts.evidence.trim())) {
    fail('done requires --evidence <commit/PR/test> — an unverifiable done is how items get lost');
  }
  const data = loadLedger(file);
  // L4: a label must match exactly one item. If the name is both an
  // R-id and a *different* item's label, it is ambiguous — error
  // instead of letting the R-id silently shadow the labelled item.
  const byId = data.items.find(x => x.id === id);
  const byLabel = data.items.filter(x => x.label === id);
  const labelOthers = byLabel.filter(x => x !== byId);
  if (byId && labelOthers.length) {
    fail(`${id} is ambiguous: it is the R-id of one item and the label of ` +
      `${labelOthers.map(x => x.id).join(', ')}; rename the label in the ledger`);
  }
  let it = byId;
  if (!it) {
    if (byLabel.length > 1) {
      fail(`label ${id} is ambiguous (${byLabel.map(x => x.id).join(', ')}); mark by R-id`);
    }
    it = byLabel[0];
  }
  if (!it) fail(`no item ${id} in ledger (ids look like R1, R2, ...)`);
  it.status = status;
  // Clear stale settlement fields on every transition: evidence from a
  // previous done must not survive a reopen/wontfix, and vice versa.
  it.evidence = status === 'done' ? opts.evidence : null;
  it.note = opts.note || null;
  it.updatedAt = new Date().toISOString();
  saveLedger(file, data);
  console.log(`${fmtItem(it)} -> ${status}`);
}

function cmdCheck(file, opts) {
  const data = loadLedger(file);
  if (!data.items.length) {
    fail('ledger is empty — nothing was reconciled; import the review text first');
  }
  // Anything not explicitly settled counts as uncleared (loadLedger
  // already rejects unknown statuses with exit 2; this is belt-and-braces).
  const pending = data.items.filter(it => it.status !== 'done' && it.status !== 'wontfix');
  const noEvidence = opts.requireEvidence
    ? data.items.filter(it => it.status === 'done' && !it.evidence) : [];
  if (pending.length || noEvidence.length) {
    if (pending.length) {
      console.error(`review-ledger check: ${pending.length} uncleared item(s) not reconciled:`);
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
  review-ledger import <file|-> [--source <label>] [--confirmed-done] [--file <ledger>]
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
    else if (a === '--confirmed-done') opts.confirmedDone = true;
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
      importText(file, text, opts.source, opts);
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
    check(items.length === 5 &&
      items.filter(i => i.status === 'pending').length === 5,
      'L1: import is all pending, confirmed-fixed heading does not auto-done');
    const ledgerDone = path.join(dir, 'ledger-confirmed.json');
    r = run(['import', input, '--confirmed-done', '--file', ledgerDone]);
    const doneItems = JSON.parse(run(['list', '--file', ledgerDone, '--json']).out);
    check(r.code === 0 && doneItems[0].status === 'done' &&
      doneItems.filter(i => i.status === 'pending').length === 4,
      'L1: --confirmed-done explicitly imports confirmed-fixed section as done');
    check(/confirmed done R1: 未知参数 exit 2/.test(r.out) &&
      !/confirmed done R2:/.test(r.out),
      'B: --confirmed-done prints each item it marks done, only those');
    check(items.some(i => i.label === 'M1' && i.severity === 'high'),
      'label and severity parsed');
    r = run(['check', '--file', ledger]);
    check(r.code === 1 && /5 uncleared/.test(r.out), 'check fails while pending remain');
    r = run(['export', '--file', ledger]);
    check(r.code === 0 && /- \[ \] R1/.test(r.out) && /- \[ \] R2/.test(r.out),
      'export is a dispatch checklist with every pending item');
    r = run(['mark', 'R2', 'wontfix', '--file', ledger]);
    check(r.code === 2, 'wontfix without reason is a usage error');
    r = run(['mark', 'R2', 'done', '--evidence', 'commit abc123', '--file', ledger]);
    check(r.code === 0, 'mark done with evidence');
    r = run(['mark', 'R3', 'done', '--file', ledger]);
    check(r.code === 2 && /done requires --evidence/.test(r.out),
      'mark done without evidence is refused');
    const r3 = JSON.parse(run(['list', '--file', ledger, '--json']).out)
      .find(i => i.id === 'R3');
    check(r3.status === 'pending' && !r3.evidence,
      'refused done leaves item pending with no evidence');
    for (const id of ['R4', 'R5']) {
      run(['mark', id, 'wontfix', '--note', 'accepted risk, documented', '--file', ledger]);
    }
    run(['mark', 'R1', 'done', '--evidence', 'PR #1 test', '--file', ledger]);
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
    // L2: illegal status in the ledger file is a usage error, never clean.
    const badStatus = path.join(dir, 'bad-status.json');
    fs.writeFileSync(badStatus, JSON.stringify({ version: 1, nextId: 2, items: [
      { id: 'R1', label: null, section: null, severity: null, text: 'x item',
        status: 'open', evidence: null, note: null, source: null, hash: 'h' }] }));
    r = run(['check', '--file', badStatus]);
    check(r.code === 2 && /invalid status/.test(r.out),
      'L2: check rejects illegal status with exit 2 (not settled, not clean)');
    r = run(['list', '--file', badStatus]);
    check(r.code === 2 && /invalid status/.test(r.out),
      'L2: list rejects illegal status with exit 2');
    // L3 + evidence clearing, isolated ledger.
    const ledger3 = path.join(dir, 'ledger-reopen.json');
    const one = path.join(dir, 'one.txt');
    fs.writeFileSync(one, '- 同一条意见又回来了\n');
    run(['import', one, '--file', ledger3]);
    run(['mark', 'R1', 'done', '--evidence', 'commit abc', '--file', ledger3]);
    r = run(['import', one, '--file', ledger3]);
    let item3 = JSON.parse(run(['list', '--file', ledger3, '--json']).out)[0];
    check(r.code === 0 && /reopened R1 \(was done\)/.test(r.out) &&
      item3.status === 'pending' && !item3.evidence && !item3.note,
      'L3: duplicate of a done item reopens pending, printed, evidence cleared');
    run(['mark', 'R1', 'wontfix', '--note', 'accepted', '--file', ledger3]);
    r = run(['import', one, '--file', ledger3]);
    item3 = JSON.parse(run(['list', '--file', ledger3, '--json']).out)[0];
    check(/reopened R1 \(was wontfix\)/.test(r.out) &&
      item3.status === 'pending' && !item3.note,
      'L3: duplicate of a wontfix item reopens pending, note cleared');
    r = run(['import', one, '--file', ledger3]);
    check(/skipped 1/.test(r.out) && /reopened 0/.test(r.out),
      'L3: duplicate of a pending item stays idempotent');
    run(['mark', 'R1', 'done', '--evidence', 'commit def', '--note', 'old note',
      '--file', ledger3]);
    run(['mark', 'R1', 'pending', '--file', ledger3]);
    item3 = JSON.parse(run(['list', '--file', ledger3, '--json']).out)[0];
    check(item3.status === 'pending' && !item3.evidence && !item3.note,
      'mark pending clears stale evidence and note');
    run(['mark', 'R1', 'wontfix', '--note', 'reason', '--file', ledger3]);
    item3 = JSON.parse(run(['list', '--file', ledger3, '--json']).out)[0];
    check(!item3.evidence && item3.note === 'reason',
      'mark wontfix clears stale evidence');
    run(['mark', 'R1', 'done', '--evidence', 'commit ghi', '--file', ledger3]);
    item3 = JSON.parse(run(['list', '--file', ledger3, '--json']).out)[0];
    check(item3.evidence === 'commit ghi' && !item3.note,
      'mark done clears stale wontfix note');
    // L4: duplicate labels are ambiguous; R-id still works.
    const ledger4 = path.join(dir, 'ledger-labels.json');
    const dupLabels = path.join(dir, 'dup-labels.txt');
    fs.writeFileSync(dupLabels, 'M1 第一条同名意见\nM1 第二条同名意见\n');
    run(['import', dupLabels, '--file', ledger4]);
    r = run(['mark', 'M1', 'done', '--evidence', 'x', '--file', ledger4]);
    check(r.code === 2 && /ambiguous/.test(r.out) && /R1, R2/.test(r.out),
      'L4: marking an ambiguous label errors and lists R-ids');
    r = run(['mark', 'R2', 'done', '--evidence', 'x', '--file', ledger4]);
    check(r.code === 0, 'L4: marking by exact R-id still works');
    // A: an R<digits> review label collides with generated R-ids.
    const ledgerA = path.join(dir, 'ledger-reserved.json');
    const reservedInput = path.join(dir, 'reserved.txt');
    fs.writeFileSync(reservedInput, 'R1 第一条意见\nR2 第二条意见\n');
    r = run(['import', reservedInput, '--file', ledgerA]);
    check(r.code === 2 && /collide with ledger R-ids/.test(r.out) &&
      !fs.existsSync(ledgerA),
      'A: importing R<digits> labels errors exit 2, nothing imported');
    // A: a pre-existing colliding label blocks import, ledger untouched.
    const collideLedger = path.join(dir, 'collide.json');
    const collideData = { version: 1, nextId: 3, items: [
      { id: 'R1', label: 'M1', section: null, severity: null, text: 'first item',
        status: 'pending', evidence: null, note: null, source: null, hash: 'h1' },
      { id: 'R2', label: 'R1', section: null, severity: null, text: 'second item',
        status: 'pending', evidence: null, note: null, source: null, hash: 'h2' }] };
    fs.writeFileSync(collideLedger, JSON.stringify(collideData));
    r = run(['import', one, '--file', collideLedger]);
    check(r.code === 2 && /colliding with ledger R-ids/.test(r.out) &&
      fs.readFileSync(collideLedger, 'utf8') === JSON.stringify(collideData),
      'A: existing R<digits> label blocks import, ledger unchanged');
    r = run(['mark', 'R1', 'done', '--evidence', 'x', '--file', collideLedger]);
    check(r.code === 2 && /ambiguous/.test(r.out) && /label of R2/.test(r.out),
      'A: mark by a name that is both R-id and another label errors exit 2');
    r = run(['mark', 'R2', 'done', '--evidence', 'x', '--file', collideLedger]);
    check(r.code === 0, 'A: mark by an uncollided R-id still works');
    // B: only headings starting with 已确认修好 / confirmed fixed count.
    const ledgerB = path.join(dir, 'ledger-confirmed-headings.json');
    const headingsInput = path.join(dir, 'headings.txt');
    fs.writeFileSync(headingsInput, [
      '【一、已确认修好】',
      '- 甲条目真的修好了',
      '【Confirmed fixed】',
      '- 乙条目也修好了',
      '【三、合并前修（已确认修好除外）】',
      '- 丙条目只是标题中段提到',
      '【Not confirmed fixed】',
      '- 丁条目明确没修好',
      '【已修好】',
      '- 戊条目措辞不够格',
    ].join('\n'));
    r = run(['import', headingsInput, '--confirmed-done', '--file', ledgerB]);
    const headingItems = JSON.parse(run(['list', '--file', ledgerB, '--json']).out);
    check(r.code === 0 &&
      headingItems.map(i => i.status).join(',') === 'done,done,pending,pending,pending',
      'B: --confirmed-done only for headings starting with 已确认修好/confirmed fixed');
    check(/confirmed done R1: 甲条目/.test(r.out) &&
      /confirmed done R2: 乙条目/.test(r.out) &&
      !/confirmed done R[345]:/.test(r.out),
      'B: printed confirmed-done lines match exactly the done items');
    // BOM: ledger files with a BOM load; source uses the escape, not a
    // literal invisible BOM character.
    const bomLedger = path.join(dir, 'bom.json');
    fs.writeFileSync(bomLedger, '\uFEFF' + JSON.stringify({ version: 1, nextId: 2, items: [
      { id: 'R1', label: null, section: null, severity: null, text: 'bom item',
        status: 'done', evidence: 'x', note: null, source: null, hash: 'h' }] }));
    r = run(['check', '--file', bomLedger]);
    check(r.code === 0, 'BOM-prefixed ledger loads');
    const src = fs.readFileSync(__filename, 'utf8');
    check(src.includes('\\uFEFF') && !src.includes('\uFEFF'),
      'source uses \\uFEFF escape, no literal BOM');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(failCount ? `\nself-test: ${failCount} failures` : '\nself-test: all pass');
  process.exit(failCount ? 1 : 0);
}

if (require.main === module) main(process.argv);
module.exports = { main, splitReview };
