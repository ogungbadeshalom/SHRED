# Shred

Shred takes a jumbled pile of bank debit/credit alerts and rebuilds the account's history. Every alert prints the balance *after* it, so the alerts chain — and only one order fits.

## Quick start

**See it work** — fresh clone:

```sh
npm ci
npm test
npm run demo
```

**Use it on your alerts.** Input is one alert per line: direction, amount, balance after, optional `ts=` timestamp. `#` starts a comment.

```
CR 25000.00 37000.50 ts=2026-11-03T10:15:00Z
DR 1500.00 35500.50 ts=2026-11-05T14:20:00Z
```

Run it (reads a file, or stdin with `-`):

```sh
npx tsx src/cli.ts demo/sample-alerts.txt
npx tsx src/cli.ts - < alerts.txt
```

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

Every balance is unique, so the order is provable: status `COMPLETE`.

## Reading the report

The headline is one of four statuses:

- `COMPLETE` — every alert placed, order proven.
- `GAPS` — alerts are missing; each hole is reported as a net movement, not invented.
- `AMBIGUOUS` — more than one order fits; the report says so, it does not pick.
- `INVALID` — some input lines were dropped as malformed, so the history cannot be complete.

Flags (`DUPLICATES`, `TIMESTAMP_CONFLICT`, `START_UNKNOWN`, …) add detail under the headline — Shred flags what it cannot prove instead of guessing.

## How it works

Each alert becomes a directed edge: balance-after minus the signed amount gives balance-before. Balances are nodes, alerts are edges, and the true history is a trail that uses every edge exactly once — found with degree checks and Hierholzer's algorithm. Exact duplicates are removed; likely duplicates are kept and flagged. Missing alerts become explicit gap edges, reported as net movements ("net DR 18,300.00"), never invented transactions. Where more than one ordering fits, Shred counts the alternatives and reports `AMBIGUOUS`; when every alert carries a timestamp, the claimed order is cross-checked against the proven one. Money is `bigint` kobo end to end — no floating point ever touches it.

## Tested

Every claim has a test in [`tests/`](tests/) — one spec file per feature: money parsing, fuzzed input that must never throw, duplicates, reconstruction, gaps, the CLI, even this README (its commands are run as real subprocesses). `npm test` runs the whole suite. Property tests with fixed seeds verify order recovery, money conservation, and no-throw on arbitrary input.

## What Shred does not do

- Needs the balance after each alert.
- Cannot detect forged alerts that are internally consistent.
- Cannot detect a missing first or last alert.
- Fees or auto-save moves that skip alerts appear as gaps.
- Without timestamps or refs, ambiguous histories are reported, not resolved, and segment order after a gap is a flagged guess.
- A run mixing `acct`-tagged and untagged alerts cannot prove which account the untagged alerts belong to — they stay in their own group and the result is flagged `UNTAGGED_ACCOUNTS`, not attributed.
- Only the plain format and one sample profile work out of the box.

## How AI tools were used

Shred was built by Claude Code agents under human direction: a person wrote the plan and reviewed each step, the agents worked test-first (tests written before each module), kept the core pure and deterministic, and added property-based tests with fixed seeds to verify the invariants — order recovery, money conservation, and never throwing on bad input.
