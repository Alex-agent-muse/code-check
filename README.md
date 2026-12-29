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

Exit code is 1 when there is any error-level finding (or any warning
with `--strict`), so it can gate a pre-commit hook or CI step. Exit code
2 means a usage error — unknown flag, missing path, or zero files
scanned — so a scan that checked nothing never looks like a clean pass.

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
| `persist-empty-on-error` | A2 | error | catch assigns empty/default and persists it (in catch, returned as `{}`/`[]`, or saved after the catch) |
| `retry-no-cap` | A4 | warn | unbounded retry loop or recursive retry with no attempt cap/backoff |
| `network-no-timeout` | A5 | warn | `fetch`/`axios`/`http.request`/`requests.*`/`urlopen` with no timeout/signal in the call arguments |
| `write-no-atomic` | A2 | warn | state/config JSON written in place, no tmp+rename in file |
| `daemon-no-heartbeat` | A6 | info | long-running process with no heartbeat/health/lock mention |
| `no-dedup-hint` | B7 | info | inbound message handling with no dedup/idempotency key in sight |
| `check-then-act` | B10 | warn | `existsSync` then `writeFileSync` on the same path (use flag `wx`) |
| `boolean-suspicious` | C11 | warn | assignment in condition, `!x === y` precedence trap, loose `== true/false` |
| `constant-multi-define` | C13 | warn/info | same `UPPER_SNAKE` constant defined more than once (warn if values differ) |
| `default-auto-on` | C14 | error/warn | `autoReply: true` and camel/snake/kebab, `enable…`/`…Enabled`, quoted-key variants, incl. `.json`/`.yaml` config files (error) or other object literal (warn) |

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

## Install

```sh
git clone https://github.com/Alex-agent-muse/code-check
ln -s "$PWD/code-check/code-check.js" /usr/local/bin/code-check
code-check --self-test
```

## License

MIT
