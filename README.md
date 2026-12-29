# code-check

A pre-submit lint for the failure modes that actually get code rejected in
review. It was derived from classifying 24 real review rejections into
three classes:

- **A. Failure paths not designed** (~10) — the happy path is right, the
  error branch is silent or does something irreversible.
- **B. Non-idempotent repeats / state advanced by the wrong event** (~8) —
  code that assumes everything happens once, in order, single-threaded.
- **C. External semantics guessed** (~6) — platform fields, flags, and
  identifier forms taken from memory instead of a real sample.

`code-check` mechanically checks what can be checked statically, then
prints the rest as a manual checklist to answer in the PR description
(at minimum A1–A3, B7, B9 — one line each).

It is a heuristic linter, not a proof. Every finding means "look here",
not "this is certainly a bug". False positives are expected; suppress a
documented decision with a reason:

```js
try { fs.unlinkSync(tmp); } catch (e) { /* already gone */ }
const fixture = { autoReply: true }; // code-check-ignore default-auto-on test fixture
```

## Usage

```sh
code-check [paths...]        # scan files/dirs (default: current dir)
code-check --json [paths...] # machine-readable output
code-check --strict          # warnings also fail (exit 1)
code-check --no-manual       # skip the manual checklist reminder
code-check --self-test       # run bundled fixture tests
```

Treat it as a reminder, not a gate: it is a heuristic, so findings need
a human look and a clean run does not prove the checklist items hold.
Exit code is 1 when there is any error-level finding (or any warning
with `--strict`, if you deliberately want warnings to fail a step).
Exit code 2 means a usage error — unknown flag, missing path, or zero
files scanned — so a scan that checked nothing never looks like a
clean pass.

Scans `.js .mjs .cjs .ts .tsx .py .sh` (plus `.json`/`.yaml`/`.yml` for
`default-auto-on`), skipping `node_modules`, `.git`, `data`, `dist`,
`build`, `vendor`, virtualenvs, test `fixtures`, and similar when walking
a directory. An explicitly named path is never skipped:
`code-check data/` scans it. Zero dependencies; needs Node.js.

## Rules

| Rule | Item | Severity | Catches |
|---|---|---|---|
| `empty-catch` | A3 | warn/info | bare `catch {}` / `except: pass`; info when a reason comment documents the decision |
| `log-only-catch` | A3 | warn | catch that only logs — no retry, no visible record (words inside log strings do not count as recovery) |
| `swallowed-error` | A3 | warn | `.catch(() => {})`, or catch/except that only returns null/None/false |
| `destructive-in-catch` | A1 | warn/info | delete/exit/logout inside catch: is the error proven permanent, not transient? Info when the error is rethrown |
| `persist-empty-on-error` | A2 | error/warn | catch assigns empty/default and persists it (in catch or saved after the catch) is error; merely returning `{}`/`[]` with no write in sight, or persisting then rethrowing, is warn. Error-recording saves (`saveErrorRecord`) do not count as persisting |
| `retry-no-cap` | A4 | warn | unbounded retry loop or recursive retry with no attempt cap/backoff |
| `network-no-timeout` | A5 | warn | global `fetch`/`axios`/`http.request`/`requests.*`/`urlopen` with no timeout/signal in the call arguments (`obj.fetch(...)` and `fetch(...) {}` method definitions are not the global) |
| `write-no-atomic` | A2 | warn | state/config JSON written in place, no tmp+rename in file |
| `daemon-no-heartbeat` | A6 | info | long-running process with no heartbeat/health/lock mention |
| `no-dedup-hint` | B7 | info | inbound message handling with no dedup/idempotency key in sight |
| `check-then-act` | B10 | warn | `existsSync` then `writeFileSync` on the same path (use flag `wx`) |
| `boolean-suspicious` | C11 | warn | assignment in condition, `!x === y` precedence trap, loose `== true/false` |
| `constant-multi-define` | C13 | warn/info | same `UPPER_SNAKE` constant defined more than once (warn if values differ); `code-check-ignore constant-multi-define` on any definition suppresses it |
| `default-auto-on` | C14 | error/warn | `autoReply: true` and camel/snake/kebab, `enable…`/`…Enabled`, quoted-key variants; error in a config/defaults container (`config`, `DEFAULT_CONFIG`, `defaultSettings`, …) or `.json`/`.yaml` config file, warn in other object literals |

## Manual checklist

Printed after every run unless `--no-manual`. These cannot be linted;
answer them in the PR description:

- **A1** Each catch: transient or permanent? Unclear ⇒ transient. Never
  delete / overwrite / log out / exit on an unclassified error.
- **A2** Read failure must not persist empty/default over real data.
- **A3** Failure is retried or lands in a visible record — not just a log.
- **A4** Retries have backoff, a cap, and expiry.
- **A5** Every network/download/subprocess call has a timeout; one stuck
  item must not block the batch.
- **A6** If the daemon itself dies, who notices?
- **B7** Running it twice (restart / retry / rescan) must not notify or
  execute twice. What is the dedup key?
- **B8** Reconciliation only processes changes after the last watermark.
- **B9** For each state transition, list the events allowed to trigger
  it; everything else must not advance it.
- **B10** Check-and-deduct on shared resources is atomic; never trust
  caller-reported sizes.
- **C11** Every platform field/flag/return value: paste one real sample
  proving your reading. Re-check booleans for inversion.
- **C12** Identifiers may have multiple forms; matching covers all.
- **C13** Each path/constant has exactly one definition source.
- **C14** Default config must not act outward on its own. Default off.

## review-ledger: checklist reconciliation

Lint cannot stop review items getting lost between "reviewer said it"
and "fix task dispatched", or nobody reconciling item-by-item before
the PR goes up. That is a process gap, so this repo also ships
`review-ledger` (same tool, `code-check ledger …` subcommand):

```sh
code-check ledger import review.txt --source "PR #1 round 2"
code-check ledger export            # pending checklist for the dispatch brief
code-check ledger mark R7 done --evidence "commit abc123, self-test pass"
code-check ledger mark R15 wontfix --note "accepted, documented in README"
code-check ledger check --require-evidence   # exit 1 while anything pending
```

Import splits review text into numbered items (numbered / labelled
`M1（高）` / bullet / sub-points) and imports **everything as
pending** — a "confirmed fixed" heading is reviewer prose, not proof;
pass `--confirmed-done` explicitly to import that section as done
(only headings *starting* with `已确认修好` / `confirmed fixed` count,
and each item settled that way is printed). Review labels in the
`R<digits>` namespace are rejected at import: they would collide with
the ledger's own R-ids and make `mark` ambiguous.
Re-importing the same text is idempotent while items are pending, but
a duplicate of a `done`/`wontfix` item **reopens it to pending** (and
prints that it did): the same comment coming back means the earlier
settlement did not hold. `done` requires `--evidence`, `wontfix`
requires a `--note` reason, transitions clear stale evidence/notes,
marking by a label that matches multiple items errors (use the R-id),
and a ledger containing an illegal status exits 2. An empty or missing
ledger also exits 2 — a check that reconciled nothing never looks like
a clean pass. Ledger file: `--file`, else `$REVIEW_LEDGER`, else
`./.review-ledger.json` (gitignored). Also installed standalone as
`review-ledger` with the same commands.

## task-ledger: unclosed-dispatch reminders

The same ledger idea, pointed at dispatched work instead of review
comments. Work gets handed out ("Sharon: Spanish LatAm list, due
21:00") and then nobody notices it never came back until a human asks
a day later. Register the dispatch; a periodic scan reminds the
dispatcher when thresholds cross, so chasing/reassigning happens on
schedule instead of on someone remembering:

```sh
code-check tasks add --who Sharon --what "Spanish LatAm list" --due 2h
code-check tasks list                 # open tasks with stage + age
code-check tasks scan                 # queue notifications for due stages
code-check tasks chase T1 --note "pinged"
code-check tasks reassign T1 --who Steven   # fresh cycle, timers reset
code-check tasks done T1 --evidence "ctx_abc123"   # delivery closes it
code-check tasks check                # exit 1 while reassignable/overdue
```

Thresholds per dispatch cycle (configurable per task with
`--chase-after` / `--reassign-after`): **chase at 15 minutes** with no
delivery, **reassignable at 30 minutes**, **overdue at the deadline**.
Each stage notifies at most once per cycle; `extend` re-arms overdue,
`reassign` resets the cycle, and a closed (`done` with evidence, or
`cancelled` with a reason) task never notifies again.

`scan` appends notifications to a local JSONL queue (deterministic
ids `T1:c1:chase`, at-least-once: queue first, flags second, consumer
dedups by id). `hooks/task-ledger-watch.sh` is the zero-token screen:
each poll runs `scan`, checks the queue past a watermark, and wakes
the dispatcher only when something is new — silent polls cost no
model call. A scan failure (corrupt ledger) wakes once per distinct
error instead of every poll or never. An example hook definition is
in `hooks/task-ledger-watch.definition.example.json`.

Ledger file: `--file`, else `$TASK_LEDGER`, else
`~/.local/state/task-ledger/tasks.json`; queue next to it
(`notifications.jsonl`, or `$TASK_LEDGER_NOTIFY`). Read-modify-write
runs under a lock file (stale locks broken), writes are tmp+rename,
and a corrupt ledger or illegal status exits 2 without overwriting —
a broken ledger must never scan as "all closed". Also installed
standalone as `task-ledger` with the same commands.

## Install

```sh
git clone https://github.com/Alex-agent-muse/code-check
ln -s "$PWD/code-check/code-check.js" /usr/local/bin/code-check
code-check --self-test
```

## License

MIT
