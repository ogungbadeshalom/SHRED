# SHRED: Build Plan for the AI Agent (v2, reviewed)

Hackathon: Code Olympics Winter 2026, **Precision lane**, solo.
Build window: Fri 18 Dec 19:00 to Mon 21 Dec 19:00 (Lagos) = 18:00 UTC Friday to 18:00 UTC Monday. Hard deadline. Submit by Mon 15:00 Lagos.
**Do not write project code before Fri 19:00 Lagos.** Keep this file outside the repo until then. First commit happens after kickoff.

## 1. What we are building
Shred takes a jumbled pile of bank alerts and rebuilds the account history.
Each alert carries an amount, a direction and the balance after it. So each alert is a step from one balance to another. Rebuilding the true order is a path problem on a graph.

Shred must:
- put alerts in the true order when the data allows it,
- flag duplicates,
- show where alerts are missing and the net amount unaccounted for,
- say honestly when more than one order fits, and never guess silently.

Scoring we are playing for: Functionality 30%, Precision mastery 30% (correct under hostile input, tests cover the edge cases), Code quality 20%, Innovation 20%.
Judges spend only 5 to 12 minutes per project. The README top and the demo must work in the first 5 minutes.

## 2. Rules for the agent
1. TypeScript, Node 20+, ESM. No runtime dependencies. Dev dependencies only: `vitest`, `fast-check`, `tsx`, `typescript`. Set `"engines": {"node": ">=20"}`.
2. Money is `bigint` kobo. Never use floating point for money.
3. **JSON.stringify cannot serialise bigint.** Output all money in JSON as strings (kobo) plus a formatted naira string. Write a test for this.
4. Core code is pure and deterministic. No `Date.now()`, no `Math.random()`. Seed all randomness in tests.
5. Never throw on bad input. Return typed errors with line number and reason. The CLI prints a clear message and exits with a code (see section 8), never a stack trace.
6. Tests first for each module. `npm test` runs everything. `npm run demo` runs the demos.
7. Commit `package-lock.json` so `npm ci` works from a fresh clone. Add `.gitignore` (node_modules, dist).
8. Small commits every 30 to 60 minutes. Commit messages say what works now.
9. Synthetic data only. No real account numbers or names in the repo.
10. Every README claim needs a test. Every limitation goes in "What Shred does not do".
11. Small functions, comments that explain WHY. The owner must be able to explain every part.

## 3. Data model

```ts
type Alert = {
  id: string;            // from input order, e.g. "a17"
  line: number;          // source line, for error messages
  direction: "CR" | "DR";
  amount: bigint;        // kobo, > 0
  balanceAfter: bigint;  // kobo
  balanceBefore: bigint; // derived: balanceAfter - signed
  ts?: number;           // ms epoch UTC, only if a full ISO timestamp was given
  day?: string;          // "MM-DD" or "YYYY-MM-DD" if only a date was given (coarse order only)
  ref?: string;
  acct?: string;         // account tag, e.g. last 4 digits
  raw: string;
};
// signed = CR ? +amount : -amount
// Each alert is an edge: balanceBefore -> balanceAfter in a directed multigraph whose nodes are balances.
```

## 4. Input formats (two only)

**A. Plain format**, one alert per line:
```
CR 25000.00 61240.50
DR 1500.00 59740.50 ts=2026-11-03T10:15:00Z ref=REF123 acct=1234
```
Rules: direction, amount, balance after, then optional `key=value` tokens (`ts`, `ref`, `acct`, `date`). Key=value avoids guessing which optional field is which. `ts` must be full ISO UTC. `date=YYYY-MM-DD` or `date=MM-DD` gives only a coarse day. Blank lines and `#` comments are ignored.

**B. Profile format**: a JSON file of regexes with named groups for bank-style text alerts. Ship ONE synthetic profile, `profiles/examplebank.json`, matching:
```
ExampleBank: Credit NGN 25,000.00 to acct ***1234 on 03/11 by transfer. Bal NGN 61,240.50.
```
Groups: direction word, amount, balance, optional day/month, optional ref, optional acct. Date without a year is never guessed: the CLI takes `--year 2026`; without it, dates are coarse day-of-year keys and a warning is shown if the span could cross a year end. Do NOT hardcode real bank formats.

Amount parsing handles `NGN`, `N`, `₦`, thousands commas, 0/1/2 decimals. Typed errors for: 3+ decimals, negatives, empty, `NaN`, `1e5`, more than 10^15 kobo, stray characters.

## 5. Modules (in `src/`)
1. `money.ts`: `parseKobo`, `formatNaira`.
2. `parse.ts`: `parseText(text, format) -> { alerts, errors }`. Handles BOM, CRLF, tabs, empty input, quotes. Cap 200,000 lines with a clear message.
3. `normalise.ts`: derive `balanceBefore`, validate (negative balance rejected unless `--allow-overdraft`), assign ids.
4. `dedupe.ts`: section 6.
5. `reconstruct.ts`: section 7.
6. `report.ts`: text and JSON output.
7. `cli.ts`: `shred <file|-> [--profile p.json] [--year 2026] [--json] [--strict] [--allow-overdraft]`. `-` reads stdin.
8. `demo/`: synthetic sample files, one per status, plus `npm run demo`.

## 6. Dedupe rules
- **Exact duplicate**: same direction, amount, balanceAfter AND same ref; or, when neither has a ref, same `ts`. Drop the extras and report "duplicate of aN".
- **Possible duplicate**: same direction, amount, balanceAfter, and nothing (no ref, no ts) to tell them apart. Keep both, flag `POSSIBLE_DUPLICATE`, list both source lines. Do not silently drop.
- Legitimate repeats exist: `+500, -500, +500` gives two identical edges A->B that are NOT duplicates. If ref or ts differs, never merge. Test this explicitly.

## 7. Reconstruction algorithm (per account group)
Group alerts by `acct` first. Alerts without `acct` form one group. Different accounts are never mixed.

For each group:

**Step 1. Build the graph and degrees.** Nodes are balances, edges are alerts. For each node, `d(v) = out(v) - in(v)`.

**Step 2. Is there a single trail?** An Eulerian trail covering every edge exists iff at most one node has d=+1, at most one has d=-1, all others are 0, and all edges are connected.
- One node d=+1 and one d=-1: the trail starts at the +1 node and ends at the -1 node.
- All nodes d=0 (a circuit, balance returned to where it started): the start is unknown. Start at the earliest alert by `ts` or `day` if any, otherwise at the smallest balance node, and flag `START_UNKNOWN`.
- Build the trail with Hierholzer's algorithm (iterative, not recursive, so 100k edges do not overflow the stack).

**Step 3. Count alternative orderings (bounded).** Only if the group has at most 5,000 edges. Backtracking search with a cap of 1,000 orderings AND a step budget (for example 2 million steps); if either is hit, report "at least N orderings" and move on. More than 1 means flag `AMBIGUOUS` and show the first alert position where two orderings differ. If `ts` or `day` is available, choose the ordering that agrees with it; otherwise report the one chosen deterministically and say it is not proven.

**Step 4. No single trail means gaps.** Alerts are missing. Use gap filling:
- A node with `d < 0` lost an outgoing alert; a node with `d > 0` lost an incoming alert. One unit of +1 and one of -1 is allowed free (the true start and end of the history).
- Add dummy "gap" edges from `d<0` nodes to `d>0` nodes until balanced. If the graph is still disconnected, chain the components with more dummy edges.
- Run Hierholzer on the augmented graph, then cut the trail at each dummy edge. Result: segments of real alerts separated by gaps.
- Each gap reports: from balance X to balance Y, net movement `Y - X` (credit or debit). Never invent individual transactions.
- Pairing and segment order are only provable when `ts` or `day` exist (use them to choose pairing and order). Without them, flag `ORDER_UNKNOWN` and say the segment order is a best guess.

**Step 5. Timestamps cross-check.** If every alert has a `ts`: sort by `ts`, break ties by balance chain, report breaks as gaps. If this disagrees with the balance-only result, flag `TIMESTAMP_CONFLICT` and show both. Do not hide the conflict.

**Output status**: a set of flags, with a headline picked by priority `INVALID > GAPS > AMBIGUOUS > COMPLETE`. Flags: `DUPLICATES`, `POSSIBLE_DUPLICATE`, `START_UNKNOWN`, `ORDER_UNKNOWN`, `TIMESTAMP_CONFLICT`. A run can be `GAPS` and `AMBIGUOUS` at once; show all flags.

**Known undetectable cases (state in README):** a missing FIRST alert or LAST alert just makes the history shorter. Nothing in the data shows it. Also a missing alert whose "before" and "after" balances are the same node as another edge can hide inside an unrelated loop.

## 8. Output and exit codes
Text report:
```
Shred report
  Alerts read: 31   Duplicates removed: 2   Status: GAPS (ORDER_UNKNOWN)

  Segment 1 (14 alerts): balance 120,000.00 -> 61,240.50
  GAP: missing alerts, net DR 18,300.00 (61,240.50 -> 42,940.50)
  Segment 2 (15 alerts): balance 42,940.50 -> 90,010.00

  Rebuilt timeline: ...
```
`--json` prints the same, machine-readable, money as strings.
Exit codes: `0` COMPLETE (or any status without `--strict`), `1` not COMPLETE under `--strict`, `2` bad usage or unreadable input. Parse errors on individual lines do not stop the run; they are listed with line numbers.

## 9. Test plan (this is the Precision score)

**Unit tests**: every money format and every rejection, plain parsing, profile parsing, each dedupe rule, JSON bigint serialisation, exit codes.

**Named edge cases**:
- empty file, whitespace only, BOM, CRLF, tabs, quoted input
- 10,000 lines OK; 200,001 lines rejected with a clear message
- performance: 100,000 alerts reconstruct in a few seconds (budgeted test)
- single alert; two alerts; all alerts identical
- `+500, -500, +500` repeat (not duplicates)
- balance exactly zero; negative balance rejected unless `--allow-overdraft`
- amount = 0, negative, 3 decimals, `1e5`, `NaN`, huge value
- shuffled input with unique balances (must recover the exact order)
- reverse-order input
- circuit case (balance returns to start): `START_UNKNOWN`
- two valid orderings: must report `AMBIGUOUS`, not pick silently
- one alert deleted from the middle; three deleted; deleted alerts that touch the same balance
- **first alert deleted and last alert deleted: NOT detectable, test asserts a valid shorter history and no crash**
- two interleaved accounts with `acct` tags are separated; without tags the result is flagged, not silently merged
- timestamps conflict with the balance chain
- date without year and no `--year`: warning shown
- malformed lines mixed with good ones: good ones processed, bad ones listed with line numbers

**Property tests (fast-check, fixed seed, a few hundred cases)**. Generate integers in a safe range and convert to bigint.
- A: random valid history, seeded shuffle, all balances unique: exact original order recovered.
- B: delete k random alerts from the middle. Always: Shred returns only alerts that were in the input (never invents), and total conservation holds (sum of returned signed amounts plus the signed net of all gaps equals last balance minus first balance of what was returned). With timestamps present: each gap's net equals the true net of the deleted alerts in that spot.
- C: add random exact duplicates (with ref): all flagged, cleaned history unchanged.
- D: fuzz the parser with arbitrary strings: never throws.

## 10. Schedule (Lagos time) with must / should / could

**Friday 19:00 to 23:30, MUST**
- scaffold repo, `npm test` and `npm run demo` stubs, lockfile committed
- `money.ts`, `parse.ts` (plain format), `normalise.ts` with tests
- `reconstruct.ts` Step 1 to 2 only: clean shuffled history, single trail via Hierholzer
- CLI prints the timeline for the demo file
- **Checkpoint: demo file in, correct timeline out, tests green, commit.** If this is not done by 01:00, tell the owner; do not start Saturday work.

**Saturday: MUST then SHOULD**
- MUST: dedupe (section 6), Step 4 gap filling with segments, flags and statuses, `--json`, `--strict`, exit codes
- MUST: Step 3 ambiguity counting with caps
- SHOULD: `ts`/`day` support and Step 5 cross-check
- SHOULD: profile format and ExampleBank profile, `--year`, `acct` grouping
- **Checkpoint Saturday 22:00: demo files reproduce COMPLETE, AMBIGUOUS, GAPS and INVALID**

**Sunday: hardening only, no big new features**
- property tests A to D, the full edge-case list, performance test
- fix every bug found; error messages with line numbers
- COULD (only if everything above is green by 14:00): one self-contained `report.html` timeline
- **Feature freeze Sunday 18:00**

**Monday**
- 09:00 to 11:00: README, architecture, limitations
- 11:00 to 12:00: 60 to 90 second demo video (broken input in, diagnosis out)
- 12:00 to 13:30: fresh clone in a new folder, `npm ci`, run every README command
- 13:30 to 14:30: submission form; repo public (check in a private window); no secrets
- **Submit by 15:00. Four hours spare.**

## 11. Cut list (drop in this order if behind)
1. HTML report
2. Profile format (keep plain format only)
3. `ts`/`day` support beyond a simple sort
4. Ambiguity counting beyond "more than one order exists"
5. `--strict`

Never cut: tests, README, demo files, honest error messages, limitations list.

## 12. Definition of done
- `npm ci && npm test` passes from a fresh clone
- `npm run demo` prints a readable report for each of the four statuses
- README: what it is, a 3-command quick start, a before/after example in the first screen, how it works (graph idea in one paragraph), edge cases covered (linked to test names), "What Shred does not do", how AI tools were used
- Public repo, no secrets, no real financial data
- Sprint-style line limits do NOT apply (Precision lane), but keep modules small

## 13. README "does not do" list (write these honestly)
- Needs the balance after each alert.
- Cannot detect forged alerts that are internally consistent.
- Cannot detect a missing first or last alert.
- Fees or auto-save moves that skip alerts appear as gaps.
- Without timestamps or refs, ambiguous histories are reported, not resolved, and segment order after a gap is a flagged guess.
- Only the plain format and one sample profile work out of the box.

## 14. First prompt to give the agent (paste at kickoff)

> Read SHRED_AGENT_PLAN.md fully. Do Friday's MUST list only. Start with the repo scaffold and failing tests for `money.ts` and `parse.ts`, then implement them, then `normalise.ts`, then `reconstruct.ts` Steps 1 and 2 for the clean shuffled case, then the CLI and a demo file. Commit after each green step. Follow every rule in section 2. Stop after the Friday checkpoint and show me the demo output and test results.
