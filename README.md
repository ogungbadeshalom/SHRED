# Shred

Discipline: Precision (Code Olympics Winter 2026), solo entry.

Shred rebuilds a bank account's history from a jumbled pile of bank debit/credit alerts — in provable order, or honestly flagged when the data cannot prove it.

## Demo

https://www.awesomescreenshot.com/video/59325423?key=8eb2d9cf3b78e0431251b647a1526a35

## See it work

```sh
npm ci
npm test
npm run demo
```

`npm run demo` prints four reports — COMPLETE, GAPS, AMBIGUOUS, INVALID — from the files in `demo/`.

## Use it on your alerts

One alert per line: direction, amount, balance after. Feed the file to stdin:

```sh
npx tsx src/cli.ts - < alerts.txt
```

`alerts.txt`:

```
DR 1500.00 35500.50
CR 600.00 36100.50
CR 25000.00 37000.50
```

Prints:

```
Shred report
  Alerts read: 3   Duplicates removed: 0   Dropped: 0   Status: COMPLETE

  Rebuilt timeline:
      1. a3  CR    25,000.00  12,000.50 -> 37,000.50
      2. a1  DR     1,500.00  37,000.50 -> 35,500.50
      3. a2  CR       600.00  35,500.50 -> 36,100.50
```

The alerts arrived shuffled; the timeline comes out in balance order.

## Before / after

Input — one fortnight of a fictitious account, alerts in arrival order (`demo/sample-alerts.txt`):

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

## Reading the report

- `COMPLETE` — every alert chains into one provable history.
- `GAPS` — alerts are missing; the report shows each segment and the net movement across the break.
- `AMBIGUOUS` — more than one ordering fits; the count and the first divergence are shown, nothing is guessed.
- `INVALID` — some lines were unusable; they are listed with line numbers.

Flags (`DUPLICATES`, `POSSIBLE_DUPLICATE`, `START_UNKNOWN`, `ORDER_UNKNOWN`, `TIMESTAMP_CONFLICT`, `UNTAGGED_ACCOUNTS`) ride under any headline; a run can carry several.

## How it works

Each alert prints the balance after it, so every alert is an edge from one balance to another. Shred puts the alerts in a graph and looks for the trail that uses each edge exactly once. Exact duplicates are dropped first; look-alikes are kept and flagged. When alerts are missing, the break is shown as a gap with its net movement — missing transactions are never invented. When several orderings fit, they are counted and the report says so instead of guessing. Timestamps, when present, are cross-checked against the balance chain. Money is bigint kobo end to end; no floating point ever touches it.

## Tested

Every claim on this page has a test under [`tests/`](tests) — money parsing, reconstruction, gaps, CLI exit codes.

Property tests with fixed seeds check the invariants: order recovery, money conservation, never throwing on bad input.

A 100,000-edge chain reconstructs in seconds; a README guard executes every command on this page as a real subprocess.

Edge cases covered by real tests:

- Empty and whitespace-only files parse to an empty result (`tests/parse.test.ts`).
- UTF-8 BOM and CRLF line endings are handled (`tests/parse.test.ts`, `tests/parse.profile.test.ts`).
- Binary garbage and arbitrary fuzzed input never throw (`tests/parse.property.test.ts`, `tests/cli.fuzz.test.ts`).
- Negative, zero, `1e5`, `NaN`, and huge amounts are rejected by money parsing (`tests/money.test.ts`).
- A 200,001-line input hits the line cap and is rejected cleanly (`tests/parse.test.ts`, `tests/cli.fuzz.test.ts`).
- Exact duplicates are dropped; possible duplicates are kept and flagged (`tests/dedupe.test.ts`, `tests/cli.test.ts`).
- Legitimate repeats (`+500`, `−500`, `+500`) are never merged (`tests/dedupe.test.ts`).
- Shuffled input — including a reversed two-edge chain — recovers the true order (`tests/reconstruct.test.ts`, `tests/reconstruct.property.test.ts`).
- Missing alerts become flagged gaps with their net movement (`tests/gaps.test.ts`, `tests/report.test.ts`).
- Ambiguous orderings are counted and reported, never guessed (`tests/ambiguity.test.ts`, `tests/report.test.ts`).
- A timestamp conflict is shown with both orderings (`tests/report.test.ts`, `tests/cli.test.ts`).
- Mixed `acct`-tagged and untagged accounts stay separate and are flagged `UNTAGGED_ACCOUNTS` (`tests/report.test.ts`, `tests/cli.test.ts`).
- Output over 64 KiB survives a real pipe (`tests/cli.test.ts`).

`npm ci && npm test` on a fresh clone is the whole check.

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

Shred was built by Claude Code agents under human direction. A person wrote the plan and reviewed each step; the agents worked test-first, keeping the core pure and deterministic. Property tests with fixed seeds verify the invariants: order recovery, money conservation, and never throwing on bad input.
