# Shred

Shred takes a jumbled pile of bank debit/credit alerts and rebuilds the account's history.

Bank alerts arrive out of order, duplicated, and incomplete — but each alert prints the balance *after* it. That means every alert is a step from one balance to another, and putting the alerts in the true order is a path problem on a graph. Shred solves it: alerts in, provable (or honestly flagged) history out. Money is `bigint` kobo end to end; no floating point ever touches it.

## Quick start

```sh
npm ci
npm test
npm run demo
```

The CLI reads a file or stdin:

```sh
npx tsx src/cli.ts demo/sample-alerts.txt
npx tsx src/cli.ts - < alerts.txt               # stdin
```

Exit codes: `0` when the input was processed (the run's status — COMPLETE, GAPS, AMBIGUOUS, INVALID — is shown in the report), `1` when `--strict` is given and the status is not COMPLETE, `2` for bad usage or unreadable input. Malformed lines never stop the run — they are listed with line numbers.

`--json` prints the same report machine-readable, and every money value is emitted twice as JSON strings — kobo (exact) and formatted naira — never a JSON number, so no floating point or bigint serialisation issue can touch the output:

```sh
npx tsx src/cli.ts demo/sample-alerts.txt --json
npx tsx src/cli.ts alerts.txt --strict          # exit 1 unless COMPLETE
```

### Bank-style text alerts: the profile format

Plain format is the default. For bank-style text alerts, `--profile` selects a JSON regex profile with named groups:

```sh
npx tsx src/cli.ts alerts.txt --profile profiles/examplebank.json
npx tsx src/cli.ts alerts.txt --profile profiles/examplebank.json --year 2026
```

`profiles/examplebank.json` is the one shipped synthetic profile (a fictitious bank; no real format is encoded). It matches lines like:

```
ExampleBank: Credit NGN 25,000.00 to acct ***1234 on 03/11 by transfer. Bal NGN 61,240.50.
```

The profile's regex captures the direction word (`Credit`/`Debit` → `CR`/`DR`), the amount and the balance — both parsed by the exact same money rules as the plain format (commas, `NGN`/`N`/`₦` prefixes, typed rejections) — plus optional `acct`, `ref`, and a `day`/`month` date. A date without a year is never guessed: without `--year` it stays a coarse day-of-year key and the report warns (and warns again if the span could cross a year end); with `--year 2026` it resolves to a real date. Bad profile files — malformed JSON, a pattern that does not compile, missing required named groups — are typed errors that exit 2 with a clear message, never a stack trace.

## Before / after

Input — one fortnight of a fictitious account, alerts in arrival order, meaning hidden by the shuffle (`demo/sample-alerts.txt`):

```
CR 25000.00 37000.50 ts=2026-11-03T10:15:00Z
CR 15000.00 45200.00 ts=2026-11-21T10:00:00Z
DR 300.50 30200.00 ts=2026-11-18T19:25:00Z
DR 15000.00 40150.50 ts=2026-11-14T09:30:00Z
CR 600.00 36100.50 ts=2026-11-06T08:45:00Z
DR 1500.00 35500.50 ts=2026-11-05T14:20:00Z
DR 4000.00 41200.00 ts=2026-11-22T09:15:00Z
CR 300.00 30500.50 ts=2026-11-17T16:40:00Z
DR 15000.00 30200.50 ts=2026-11-16T11:05:00Z
CR 19000.00 55100.50 ts=2026-11-09T12:00:00Z
CR 50.00 55150.50 ts=2026-11-10T18:02:00Z
CR 5050.00 45200.50 ts=2026-11-15T13:10:00Z
```

Output (`npx tsx src/cli.ts demo/sample-alerts.txt`):

```
Shred report
  Alerts read: 12   Duplicates removed: 0   Dropped: 0   Status: COMPLETE

  Rebuilt timeline:
      1. a1  CR    25,000.00  12,000.50 -> 37,000.50  (ts)
      2. a6  DR     1,500.00  37,000.50 -> 35,500.50  (ts)
      3. a5  CR       600.00  35,500.50 -> 36,100.50  (ts)
      4. a10  CR    19,000.00  36,100.50 -> 55,100.50  (ts)
      5. a11  CR        50.00  55,100.50 -> 55,150.50  (ts)
      6. a4  DR    15,000.00  55,150.50 -> 40,150.50  (ts)
      7. a12  CR     5,050.00  40,150.50 -> 45,200.50  (ts)
      8. a9  DR    15,000.00  45,200.50 -> 30,200.50  (ts)
      9. a8  CR       300.00  30,200.50 -> 30,500.50  (ts)
     10. a3  DR       300.50  30,500.50 -> 30,200.00  (ts)
     11. a2  CR    15,000.00  30,200.00 -> 45,200.00  (ts)
     12. a7  DR     4,000.00  45,200.00 -> 41,200.00  (ts)
```

Every balance is unique here, so the order is provable and the status is `COMPLETE`. When the data does not allow proof, Shred says so instead of guessing: statuses are `COMPLETE`, `GAPS`, `AMBIGUOUS` and `INVALID`, with flags like `DUPLICATES`, `POSSIBLE_DUPLICATE`, `START_UNKNOWN`, `ORDER_UNKNOWN`, `TIMESTAMP_CONFLICT`, `UNTAGGED_ACCOUNTS`. A run can carry several flags at once.

Two of those flags deserve a word each. `TIMESTAMP_CONFLICT` fires when every alert carries a `ts` and the order the timestamps claim contradicts the order the balance chain proves — the report shows both orderings and picks neither. `UNTAGGED_ACCOUNTS` fires when a run mixes `acct`-tagged alerts with untagged ones: the untagged alerts are kept in their own group, but nothing in the data proves which account they really belong to, so the result is flagged rather than silently merged.

## How it works

Each alert is derived into a directed edge — balance-before (balance-after minus the signed amount) to balance-after — in a multigraph whose nodes are balances, and rebuilding the history means finding an Eulerian trail that uses every edge exactly once. Degree checks decide whether a single trail can exist at all: at most one node with one more outgoing than incoming edge (the true start), at most one with the reverse (the true end), everything connected. When those conditions hold, Hierholzer's algorithm (iterative, so 100,000 edges do not overflow the stack) lays out the trail; a circuit that returns to its starting balance has no provable start, so Shred picks a deterministic one and flags `START_UNKNOWN`. Exact duplicates are removed first; likely duplicates are kept and flagged, never silently dropped. When no single trail exists, alerts are missing: Shred adds explicit gap edges between imbalanced nodes, cuts the finished trail at each gap, and reports every gap as a net movement (e.g. "net DR 18,300.00") rather than inventing transactions. Where more than one ordering fits, a bounded search counts the alternatives; more than one means the history is reported as `AMBIGUOUS`, with the first position where two orderings differ, not silently resolved. When every alert carries a `ts`, the timestamp order is cross-checked against the balance chain; a disagreement flags `TIMESTAMP_CONFLICT` and shows both orderings — never one silently chosen. And when a run mixes `acct`-tagged alerts with untagged ones, the untagged group is kept separate but flagged `UNTAGGED_ACCOUNTS`, because nothing in the data proves which account it belongs to.

## Edge cases covered

Every claim above has a test; `npm test` runs the whole suite (one spec file per bullet below) across:

- **Money parsing** — kobo/naira formats, `NGN`/`N`/`₦` prefixes, thousands commas, and rejections: negatives, 3+ decimals, `1e5`, `NaN`, overflow past 10¹⁵ kobo, stray characters (`tests/money.test.ts`).
- **Input handling** — BOM, CRLF, tabs, blank lines, `#` comments, quoted values, empty and whitespace-only files, a 200,000-line cap with a clear message, and arbitrary fuzzed input that must never throw (`tests/parse.test.ts`, `tests/parse.property.test.ts`).
- **Balance validation** — derived balance-before, balance of exactly zero, negative balances rejected unless `--allow-overdraft` (`tests/normalise.test.ts`).
- **Duplicates** — exact duplicates dropped with "duplicate of aN"; possible duplicates kept and flagged with both source lines; legitimate repeats like `+500, -500, +500` never merged (`tests/dedupe.test.ts`, `tests/dedupe.property.test.ts`).
- **Reconstruction** — shuffled input with unique balances recovers the exact original order; circuits flag `START_UNKNOWN`; interleaved accounts (`acct` tags) are separated, never merged; a 100,000-edge chain reconstructs in seconds (`tests/reconstruct.test.ts`).
- **Gaps (issue #6)** — one, two or three alerts deleted from the middle produce segments separated by GAP lines with the net movement; consecutive deletions merge into one gap; the first or last alert deleted stays a valid shorter history (undetectable, by design); disconnected circuits are chained with gap edges and flagged; timestamps or dates, when complete, prove the segment order and pick the walk's start/end (earliest outgoing / latest incoming key), otherwise `ORDER_UNKNOWN` says the order is a best guess; dates rank by (month, day) only — a year-full date never outranks a yearless one by its year, and coarse days cannot prove across a year boundary (`tests/gaps.test.ts`, `tests/gaps.property.test.ts`).
- **The gap report** — `Segment N (k alerts): balance X -> Y` lines alternating with `GAP: missing alerts, net CR/DR n (X -> Y)` lines, followed by the rebuilt timeline (`tests/report.test.ts`).
- **The timestamp cross-check (issue #13)** — when every alert has a `ts`, the ts order is cross-checked against the balance chain: agreement produces no flag and the timeline is the ts order (ties chained by balance), disagreement flags `TIMESTAMP_CONFLICT` and shows both orderings with the break positions — never one silently preferred; ties between equal-ts alerts produce no false conflict; mixed ts/no-ts input skips the check (`tests/timestamp.test.ts`, `tests/report.test.ts`).
- **The untagged-accounts flag (issue #13)** — a run mixing `acct`-tagged and untagged alerts keeps the untagged group separate and flags `UNTAGGED_ACCOUNTS` with a note; all-tagged and all-untagged runs do not flag; a coverage-guard test produces every status-set flag (`tests/report.test.ts`, `tests/cli.test.ts`).
- **The CLI** — stdin via `-`, per-line errors with line numbers alongside good lines, exit codes 0/1/2, `--json` with all money as kobo/naira strings (bigint-safe serialisation), `--strict` exit discipline, empty stdin, the 200,001-line rejection, and no stack trace ever (`tests/cli.test.ts`, `tests/cli.json.test.ts`, `tests/cli.fuzz.test.ts`).
- **The README itself** — every quick-start command is executed as a real subprocess and its exit code checked against this page, so documented commands cannot drift from the CLI (`tests/readme.test.ts`).
- **Profile format** — `Credit`/`Debit` mapping via `directionWords`, amounts with commas and `₦`/`NGN` prefixes through the same money rules, optional `acct`/`ref`/`day`/`month` absent or present, malformed profile text lines listed by line number, half and out-of-range dates rejected, bad profile JSON / missing named groups / uncompilable patterns exiting 2, `--year` resolving coarse dates, year-end warnings, and the ExampleBank demo reconstructing identically to the plain demo (`tests/profile.test.ts`, `tests/parse.profile.test.ts`, `tests/cli.profile.test.ts`).
- **Property tests** — fixed-seed fast-check: order recovery under seeded shuffles, conservation of money across deleted alerts and gaps (with ts/day evidence attached: endpoint honesty and the `ORDER_UNKNOWN` flag matching the shared key order), duplicate cleanup, and parser fuzzing (`tests/*.property.test.ts`).

## What Shred does not do

- Needs the balance after each alert.
- Cannot detect forged alerts that are internally consistent.
- Cannot detect a missing first or last alert.
- Fees or auto-save moves that skip alerts appear as gaps.
- Without timestamps or refs, ambiguous histories are reported, not resolved, and segment order after a gap is a flagged guess.
- A run mixing `acct`-tagged and untagged alerts cannot prove which account the untagged alerts belong to — they stay in their own group and the result is flagged `UNTAGGED_ACCOUNTS`, not attributed.
- `--allow-overdraft` only covers a derived negative starting balance. A printed negative balance (e.g. -100.00) is always rejected.
- Only the plain format and one sample profile work out of the box.

## How AI tools were used

Shred was built by Claude Code agents under human direction: a person wrote the plan and reviewed each step, the agents worked test-first (tests written before each module), kept the core pure and deterministic, and added property-based tests with fixed seeds to verify the invariants — order recovery, money conservation, and never throwing on bad input.
