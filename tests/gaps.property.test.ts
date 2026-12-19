import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { normalise } from "../src/normalise.js";
import { reconstruct } from "../src/reconstruct.js";
import type { SegmentsResult } from "../src/reconstruct.js";
import type { ParsedAlert } from "../src/parse.js";
import type { NormalisedAlert } from "../src/normalise.js";

// Plan section 9, property test B (issue #6): delete k random MIDDLE alerts
// from a valid history, shuffle, and check two invariants for every case:
//   1. Shred returns only alerts that were in the input (never invents).
//   2. Conservation: the sum of returned signed amounts plus the signed net
//      of all gaps equals last balance minus first balance of what was
//      returned — the money story closes end to end.
// Also: items chain structurally (each segment starts at the balance its
// preceding gap ended at), and first/last deletions yield a clean trail.
// Fixed seed + bounded runs keeps this deterministic and fast (plan rule 4).
//
// Issue #65: the ts/day evidence surface in gap filling had ZERO property
// coverage — the generator built alerts without ts/day, so evidenceStart and
// evidenceEnd always returned undefined and orderProven always saw
// kind === undefined. One more property generates evidence-bearing piles in
// three modes ("ts", "day", "mixed"), over the same deleted-middle shapes:
//   3. endpoint honesty — the rebuilt walk starts at the evidence-driven
//      start node (min outgoing key, ties -> smaller balance) and ends at
//      the evidence-driven end node (max incoming key, ties -> larger
//      balance); with incomplete evidence it falls back to the balance rule
//      (smallest surplus start, largest deficit end);
//   4. the order flag biconditional — with complete evidence, ORDER_UNKNOWN
//      is raised iff the rebuilt order is NOT non-decreasing by the shared
//      key; with incomplete evidence it is always raised.
// The day pool mixes yearless "MM-DD" with year-full "YYYY-MM-DD" forms that
// the year-blind shared key (#40) and a year-sensitive key rank in OPPOSITE
// orders ("12-31" vs "2025-01-01") — so the property fails on the old
// year-sensitive dayKeyNum and pins the one-day rule for the gaps path too.

let lineCounter = 0;
function alertFromEdge(
  direction: "CR" | "DR",
  amountKobo: bigint,
  balanceAfterKobo: bigint,
  truePosition: number,
): ParsedAlert {
  lineCounter += 1;
  return {
    id: "a0",
    line: lineCounter,
    direction,
    amount: amountKobo,
    balanceAfter: balanceAfterKobo,
    ref: `r${truePosition}`,
    raw: "",
  };
}

/** Deterministic Fisher-Yates over a copy, driven by a fast-check integer array. */
function seededShuffle<T>(items: readonly T[], keys: readonly number[]): T[] {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.abs(keys[i] ?? 0) % (i + 1);
    const tmp = out[i] as T;
    out[i] = out[j] as T;
    out[j] = tmp;
  }
  return out;
}

/** Valid history with distinct balances (same builder as property A). */
function buildHistory(
  len: number,
  step: bigint,
  keys: readonly number[],
): ParsedAlert[] {
  const multipliers = seededShuffle(
    Array.from({ length: len + 1 }, (_, i) => i + 1),
    keys,
  );
  const base = 100_000_000n * step;
  const balances: bigint[] = multipliers.map((m) => base + BigInt(m) * step);

  const trueOrder: ParsedAlert[] = [];
  for (let i = 0; i < len; i++) {
    const before = balances[i] as bigint;
    const after = balances[i + 1] as bigint;
    if (after > before) {
      trueOrder.push(alertFromEdge("CR", after - before, after, i));
    } else {
      trueOrder.push(alertFromEdge("DR", before - after, after, i));
    }
  }
  return trueOrder;
}

/** Delete k interior positions (never 0 or len-1) deterministically. */
function deleteMiddle(len: number, k: number, keys: readonly number[]): Set<number> {
  const interior: number[] = [];
  for (let i = 1; i < len - 1; i++) interior.push(i);
  const victims = new Set<number>();
  for (let i = 0; i < k && interior.length > 0; i++) {
    // Deterministic pick from the remaining interior positions.
    const idx = Math.abs(keys[(i * 7 + 3) % keys.length] ?? 0) % interior.length;
    const pos = interior.splice(idx, 1)[0] as number;
    victims.add(pos);
  }
  return victims;
}

/** Both structural invariants, shared by the property and the named cases. */
function checkInvariants(
  result: ReturnType<typeof reconstruct>,
  inputAlerts: readonly NormalisedAlert[],
): void {
  // Never invents: every alert Shred returns came from the input, once each.
  const returned = result.kind === "trail"
    ? result.timeline
    : result.kind === "segments"
      ? result.segments.flatMap((s) => s.alerts)
      : [];
  expect(new Set(returned.map((a) => a.ref))).toEqual(new Set(inputAlerts.map((a) => a.ref)));
  expect(returned).toHaveLength(inputAlerts.length);

  if (result.kind === "trail") {
    // Conservation for a clean trail: sum of signed = last - first balance.
    const signed = returned.reduce(
      (acc, a) => acc + (a.direction === "CR" ? a.amount : -a.amount),
      0n,
    );
    if (returned.length > 0) {
      expect(signed).toBe(
        returned[returned.length - 1]!.balanceAfter - returned[0]!.balanceBefore,
      );
    }
    return;
  }
  if (result.kind !== "segments") return;

  // Conservation with gaps: signed amounts + signed gap nets = walk end -
  // walk start. The walk STARTS at the first item's balance — which is the
  // first real alert's balanceBefore, or the first gap's `from` when the
  // trail opens with a gap (empty leading segment: a deficit node with no
  // outgoing real alert bounces the walk straight into the next dummy).
  const signed = returned.reduce(
    (acc, a) => acc + (a.direction === "CR" ? a.amount : -a.amount),
    0n,
  );
  const gapNet = result.gaps.reduce((acc, g) => acc + g.net, 0n);
  const firstSeg = result.segments[0]!.alerts;
  const lastSeg = result.segments[result.segments.length - 1]!.alerts;
  const walkStart =
    firstSeg.length > 0 ? firstSeg[0]!.balanceBefore : result.gaps[0]!.from;
  const walkEnd =
    lastSeg.length > 0
      ? lastSeg[lastSeg.length - 1]!.balanceAfter
      : result.gaps[result.gaps.length - 1]!.to;
  expect(signed + gapNet).toBe(walkEnd - walkStart);

  // Structural chaining: each gap starts where the previous item ended, and
  // each segment starts where the previous gap ended. Empty segments (two
  // consecutive gaps) chain gap.to -> next gap.from.
  const segs = result.segments;
  for (let i = 0; i < result.gaps.length; i++) {
    const gap = result.gaps[i] as { from: bigint; to: bigint };
    const before = segs[i]!.alerts;
    const after = segs[i + 1]!.alerts;
    if (before.length > 0) {
      expect(before[before.length - 1]!.balanceAfter).toBe(gap.from);
    } else if (i > 0) {
      // Empty segment between two gaps: the walk hopped straight through.
      expect(gap.from).toBe((result.gaps[i - 1] as { to: bigint }).to);
    }
    if (after.length > 0) {
      expect(after[0]!.balanceBefore).toBe(gap.to);
    }
  }
}

/** Non-empty segments flattened, for the conservation endpoints. */
function flattenSegments(r: SegmentsResult): NormalisedAlert[] {
  const nonEmpty = r.segments.filter((s) => s.alerts.length > 0);
  // Conservation endpoints use the actual first/last real alerts.
  const flat: NormalisedAlert[] = [];
  for (const s of nonEmpty) flat.push(...s.alerts);
  return flat;
}

describe("reconstruct - property B (deleted middle alerts, gaps conserve money)", () => {
  it("returns only input alerts and closes the money story for every case", () => {
    const lenArb = fc.integer({ min: 3, max: 30 }); // need interior positions
    const kArb = fc.integer({ min: 1, max: 4 });
    const stepArb = fc.bigInt({ min: 1n, max: 10_000_000n });

    fc.assert(
      fc.property(
        lenArb,
        kArb,
        stepArb,
        fc.array(fc.integer({ min: 0, max: 2 ** 31 - 1 }), {
          minLength: 61,
          maxLength: 61,
        }),
        (len, k, step, keys) => {
          const trueOrder = buildHistory(len, step, keys);
          const victims = deleteMiddle(len, k, keys);
          if (victims.size === 0) return; // k > interior count: skip
          const survivors = trueOrder.filter((_, i) => !victims.has(i));
          const pile = seededShuffle(survivors, keys);
          const { alerts: clean, problems } = normalise(pile);
          expect(problems).toEqual([]);
          const result = reconstruct(clean);
          // Only input alerts, structural chaining, conservation.
          checkInvariants(result, clean);
        },
      ),
      { seed: 0xb0b, numRuns: 150 },
    );
  });

  it("first alert deleted: a valid shorter trail, no crash, same invariants", () => {
    const lenArb = fc.integer({ min: 2, max: 25 });
    const stepArb = fc.bigInt({ min: 1n, max: 10_000_000n });
    fc.assert(
      fc.property(
        lenArb,
        stepArb,
        fc.array(fc.integer({ min: 0, max: 2 ** 31 - 1 }), {
          minLength: 41,
          maxLength: 41,
        }),
        (len, step, keys) => {
          const trueOrder = buildHistory(len, step, keys);
          const survivors = trueOrder.slice(1); // drop the FIRST alert
          const pile = seededShuffle(survivors, keys);
          const { alerts: clean } = normalise(pile);
          const result = reconstruct(clean);
          // Removing the first alert leaves a complete open trail: no gaps
          // can be proven (plan section 7: undetectable), so a trail result.
          expect(result.kind).toBe("trail");
          checkInvariants(result, clean);
        },
      ),
      { seed: 0xb1, numRuns: 60 },
    );
  });

  it("last alert deleted: a valid shorter trail, no crash, same invariants", () => {
    const lenArb = fc.integer({ min: 2, max: 25 });
    const stepArb = fc.bigInt({ min: 1n, max: 10_000_000n });
    fc.assert(
      fc.property(
        lenArb,
        stepArb,
        fc.array(fc.integer({ min: 0, max: 2 ** 31 - 1 }), {
          minLength: 41,
          maxLength: 41,
        }),
        (len, step, keys) => {
          const trueOrder = buildHistory(len, step, keys);
          const survivors = trueOrder.slice(0, -1); // drop the LAST alert
          const pile = seededShuffle(survivors, keys);
          const { alerts: clean } = normalise(pile);
          const result = reconstruct(clean);
          expect(result.kind).toBe("trail");
          checkInvariants(result, clean);
        },
      ),
      { seed: 0xb2, numRuns: 60 },
    );
  });
});

// ---------------------------------------------------------------------------
// Evidence modes (issue #65): the ts/day surface in gap filling.
// Key indices 40.. drive the evidence — disjoint from the shuffler's ranges
// (deleteMiddle reads keys[(i*7+3) % keys.length] over a 41- or 61-length
// array; 40+ collides only with the 61-length arrays' tail, which seededShuffle
// also reads — so evidence keys start at 80 to stay fully disjoint).
// ---------------------------------------------------------------------------

type EvidenceMode = "ts" | "day" | "mixed";

/**
 * ts pool from a small set of values — ties are guaranteed whenever the pile
 * has more alerts than the pool, and ties are what the min/max-scan and the
 * balance tie-break must survive (issue #19's class of bug).
 */
const TS_POOL = [1000, 2000, 3000] as const;

/**
 * Day pool mixing yearless "MM-DD" and year-full "YYYY-MM-DD" forms that
 * COLLIDE on the shared (month, day) key — and that a year-sensitive key
 * ranks in the OPPOSITE order ("12-31" yearless = 1231 vs "2025-01-01" =
 * 20250101; (month, day) says 12-31 is later, the year-sensitive key says
 * earlier). The exact shapes that made the gaps evidence path diverge from
 * the shared #40 rule (issue #65) and from ambiguity.ts's daySortKey.
 */
const DAY_POOL = ["12-31", "2025-01-01", "03-01", "2025-06-15"] as const;

/**
 * Attach time evidence to a generated pile (returns a copy; the `ref` field
 * encodes the true position, so keys derive from it, not from array order).
 *  - "ts": every alert gets a ts from TS_POOL — ties guaranteed once len >= 3;
 *  - "day": every alert gets a day from DAY_POOL — complete day evidence in
 *    mixed yearless/year-full forms;
 *  - "mixed": ts on a subset only — the key is provably incomplete, so
 *    evidenceStart/evidenceEnd must return undefined and the balance-order
 *    fallback applies (evidence ignored entirely, exactly like no evidence).
 */
function withEvidence(
  pile: readonly ParsedAlert[],
  mode: EvidenceMode,
  keys: readonly number[],
): ParsedAlert[] {
  return pile.map((a, i) => {
    const copy: ParsedAlert = { ...a };
    const k = keys[80 + i] ?? 0;
    if (mode === "ts") {
      copy.ts = TS_POOL[k % TS_POOL.length] as number;
    } else if (mode === "day") {
      copy.day = DAY_POOL[k % DAY_POOL.length] as string;
    } else if (k % 2 === 0) {
      copy.ts = TS_POOL[k % TS_POOL.length] as number; // partial presence
    }
    return copy;
  });
}

/** The shared day key, computed independently of reconstruct's daySortKeyNum. */
function oracleDayKey(day: string): number {
  const mm = Number.parseInt(day.slice(-5, -3), 10);
  const dd = Number.parseInt(day.slice(-2), 10);
  return mm * 100 + dd;
}

/** An alert's evidence key in this mode; undefined = no key on that alert. */
function keyOf(a: NormalisedAlert, mode: EvidenceMode): number | undefined {
  if (mode === "ts") return a.ts;
  if (mode === "day") return a.day === undefined ? undefined : oracleDayKey(a.day);
  return a.ts; // mixed: ts on a subset
}

/**
 * Independent endpoint oracle (issue #65): replicate evidenceStart's contract
 * with its own math — the surplus node (d > 0) with the smallest outgoing
 * key, ties by smaller balance; and evidenceEnd's — the deficit node (d < 0)
 * with the largest incoming key, ties by larger balance. Returns the balance
 * fallback (smallest surplus / largest deficit) when the evidence is
 * incomplete (mode "mixed") or no candidate node carries a key.
 */
function oracleEndpoints(
  alerts: readonly NormalisedAlert[],
  mode: EvidenceMode,
): { start: bigint; end: bigint } {
  // Degrees over the alert multigraph, independent of buildGraph.
  const degree = new Map<bigint, number>();
  const bump = (v: bigint, d: number) => degree.set(v, (degree.get(v) ?? 0) + d);
  for (const a of alerts) {
    bump(a.balanceBefore, 1);
    bump(a.balanceAfter, -1);
  }
  const complete = alerts.every((a) => keyOf(a, mode) !== undefined);

  const surplus: bigint[] = [];
  const deficit: bigint[] = [];
  for (const [v, d] of degree) {
    if (d > 0) surplus.push(v);
    else if (d < 0) deficit.push(v);
  }
  const asc = (a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0);

  const startFallback = surplus.slice().sort(asc)[0] as bigint;
  const endFallback = deficit.slice().sort(asc)[deficit.length - 1] as bigint;
  if (!complete || surplus.length === 0 || deficit.length === 0) {
    return { start: startFallback, end: endFallback };
  }

  // Smallest outgoing key per surplus node; ties across nodes break by
  // smaller balance. An outgoing alert is one with balanceBefore === v.
  let start: bigint | undefined;
  let startKey: number | undefined;
  for (const v of surplus) {
    let k: number | undefined;
    for (const a of alerts) {
      if (a.balanceBefore !== v) continue;
      const ka = keyOf(a, mode) as number;
      if (k === undefined || ka < k) k = ka;
    }
    if (k === undefined) continue;
    if (startKey === undefined || k < startKey || (k === startKey && v < (start as bigint))) {
      start = v;
      startKey = k;
    }
  }
  // Largest incoming key per deficit node; ties by larger balance.
  let end: bigint | undefined;
  let endKey: number | undefined;
  for (const v of deficit) {
    let k: number | undefined;
    for (const a of alerts) {
      if (a.balanceAfter !== v) continue;
      const ka = keyOf(a, mode) as number;
      if (k === undefined || ka > k) k = ka;
    }
    if (k === undefined) continue;
    if (endKey === undefined || k > endKey || (k === endKey && v > (end as bigint))) {
      end = v;
      endKey = k;
    }
  }
  return { start: start ?? startFallback, end: end ?? endFallback };
}

describe("reconstruct - property B2: deleted-middle piles with ts/day evidence (issue #65)", () => {
  it("endpoint honesty and the ORDER_UNKNOWN biconditional, in ts / day / mixed modes", () => {
    const lenArb = fc.integer({ min: 3, max: 24 });
    const kArb = fc.integer({ min: 1, max: 3 });
    const stepArb = fc.bigInt({ min: 1n, max: 10_000_000n });
    const modeArb = fc.constantFrom<EvidenceMode>("ts", "day", "mixed");

    fc.assert(
      fc.property(
        lenArb,
        kArb,
        stepArb,
        modeArb,
        fc.array(fc.integer({ min: 0, max: 2 ** 31 - 1 }), {
          minLength: 90,
          maxLength: 90,
        }),
        (len, k, step, mode, keys) => {
          const trueOrder = buildHistory(len, step, keys);
          const victims = deleteMiddle(len, k, keys);
          if (victims.size === 0) return; // k > interior count: skip
          const survivors = trueOrder.filter((_, i) => !victims.has(i));
          const pile = withEvidence(seededShuffle(survivors, keys), mode, keys);
          const { alerts: clean, problems } = normalise(pile);
          expect(problems).toEqual([]);
          const result = reconstruct(clean);
          // Money and structure invariants still hold with evidence attached.
          checkInvariants(result, clean);
          if (result.kind !== "segments") return; // never observed for middle deletions

          // The evidence traversed the same code the oracle models: with
          // complete evidence the walk starts/ends at the evidence nodes;
          // incomplete evidence falls back to the balance rule.
          const oracle = oracleEndpoints(clean, mode);
          const firstBalance =
            result.segments[0]!.alerts.length > 0
              ? (result.segments[0]!.alerts[0] as NormalisedAlert).balanceBefore
              : (result.gaps[0] as { from: bigint }).from;
          expect(firstBalance).toBe(oracle.start);
          const lastSeg = result.segments[result.segments.length - 1]!.alerts;
          const lastBalance =
            lastSeg.length > 0
              ? (lastSeg[lastSeg.length - 1] as NormalisedAlert).balanceAfter
              : (result.gaps[result.gaps.length - 1] as { to: bigint }).to;
          expect(lastBalance).toBe(oracle.end);

          // ORDER_UNKNOWN biconditional. The rebuilt order is the flattened
          // segment sequence (gaps carry no alerts, so the key order of the
          // real alerts is exactly the walk's real-edge order).
          const rebuilt = result.segments.flatMap((s) => s.alerts);
          const nonDecreasing = rebuilt.every(
            (a, i) =>
              i === 0 ||
              (keyOf(a, mode) as number) >= (keyOf(rebuilt[i - 1] as NormalisedAlert, mode) as number),
          );
          const complete = clean.every((a) => keyOf(a, mode) !== undefined);
          const flagged = result.flags.includes("ORDER_UNKNOWN");
          if (complete) {
            // NaN days (malformed) would also flag — the pool has none, so
            // the biconditional is exact here.
            expect(flagged).toBe(!nonDecreasing);
          } else {
            // Incomplete evidence is ignored entirely: always a best guess.
            expect(flagged).toBe(true);
          }
        },
      ),
      { seed: 0xb65, numRuns: 150 },
    );
  });
});
