import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { countOrderings } from "../src/ambiguity.js";
import type { NormalisedAlert } from "../src/normalise.js";

// Issue #41: the bounded backtracking search in src/ambiguity.ts was the last
// core module without a property test. Its risk surface is state restored on
// backtrack: per-frame scan pointers (ambiguity.ts:97), the used-bitset
// restore on pop (lines 155-168), the viability walk's own used-toggle (lines
// 198-215), and the second backtracking search in findAgreeing (lines
// 331-383) sharing the budget. A state-restore bug there undercounts
// orderings only on some graph shapes, which unit tests with hand-picked
// shapes can miss.
//
// Five properties, over random small valid multigraphs (2-8 alerts, balances
// from a tiny set so parallel edges and repeated loops arise):
//   1. termination — countOrderings returns (never throws) and respects the caps;
//   2. timeline validity — chains through balances, uses every alert exactly once;
//   3. the uniqueness claim — searchComplete && !ambiguous ⇒ orderingCount === 1;
//   4. divergence honesty — alertB is genuinely viable at the reported position.
//
// The oracle is an independent RECURSIVE full enumeration of all Eulerian
// orderings (the production search is iterative with an explicit stack — a
// different shape on purpose, so a shared bug class cannot pass both). Fixed
// seed + bounded runs keeps it deterministic and fast (plan rule 4).
//
// Issue #57: the ts/day evidence path (pickEvidence, findAgreeing's
// backtracking with non-decreasing-key pruning, the Int64Keys scan keys, and
// the proven=true fallback) originally had ZERO oracle coverage — the
// generators built alerts without ts/day, so pickEvidence always returned
// {kind: "none"} and 300 runs were pure no-evidence search. One more
// property generates evidence-bearing graphs, over the same shapes and three
// evidence modes ("ts", "day", "mixed"):
//   5. evidence honesty — with complete ts/day evidence the reported
//      timeline is non-decreasing by the shared key whenever an agreeing
//      ordering exists, and proven === (an ordering agrees OR the ordering
//      is unique-and-complete); incomplete evidence ("mixed") is ignored
//      entirely, exactly like no evidence.
// Day-key graphs ARE oracled: the oracle replicates circuitStartNode's
// evidence-dependent circuit start (min (ts, line); min (month, day, line);
// else smallest balance) with its own key math, and the day pool mixes
// yearless "MM-DD" with year-full "YYYY-MM-DD" forms that collide on the
// shared key — the exact #40 dates (12-31 / 2024-12-31 vs 2025-03-01).

// Balance pool (kobo): tiny on purpose. With 2-4 nodes and up to 8 edges,
// parallel edges (same before/after pair) and repeated 2-loops arise often —
// exactly the shapes where several orderings chain through the same balances.
const POOL: readonly bigint[] = [100n, 400n, 900n, 1600n, 2500n];

/** A valid alert edge `from` --signed--> `to`; amount > 0, no self-loops. */
function edgeBetween(from: bigint, to: bigint, line: number): NormalisedAlert {
  const direction = to > from ? "CR" : "DR";
  const amount = to > from ? to - from : from - to;
  return {
    id: `a${line}`,
    line,
    direction,
    amount,
    balanceAfter: to,
    balanceBefore: from,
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

/**
 * Generator 1 — a random walk over a tiny node universe, then shuffled.
 * Every walk is by construction an Eulerian multigraph (the walk itself is a
 * trail covering each edge once), so these shapes always reach the search.
 * The bounce move (revisit the previous node) breeds repeated 2-loops, the
 * strongest ambiguity fuel there is.
 */
function walkAlerts(n: number, universeSize: number, keys: readonly number[]): NormalisedAlert[] {
  const pool = POOL.slice(0, universeSize);
  const nodes: bigint[] = [pool[keys[0]! % universeSize] as bigint];
  for (let i = 1; i <= n; i++) {
    const cur = nodes[i - 1] as bigint;
    const prev = i >= 2 ? (nodes[i - 2] as bigint) : undefined;
    const k = keys[i] ?? 0;
    if (prev !== undefined && k % 4 === 0) {
      nodes.push(prev); // bounce back: consecutive nodes always differ
    } else {
      const step = 1 + (k % (universeSize - 1)); // 1..universeSize-1: never a self-loop
      nodes.push(pool[(pool.indexOf(cur) + step) % universeSize] as bigint);
    }
  }
  const inWalkOrder = nodes
    .slice(0, -1)
    .map((from, i) => edgeBetween(from, nodes[i + 1] as bigint, i + 1));
  return seededShuffle(inWalkOrder, keys.slice(16, 16 + n));
}

/**
 * Generator 2 — edges chosen independently (both endpoints random). Most
 * piles are NOT one Eulerian trail, exercising the not-ok path; occasionally
 * the degree condition lands and the full cross-check applies too.
 */
function arbitraryAlerts(n: number, keys: readonly number[]): NormalisedAlert[] {
  const edges: NormalisedAlert[] = [];
  for (let i = 0; i < n; i++) {
    const ui = (keys[2 * i] ?? 0) % POOL.length;
    const vi = (ui + 1 + ((keys[2 * i + 1] ?? 0) % (POOL.length - 1))) % POOL.length;
    edges.push(edgeBetween(POOL[ui] as bigint, POOL[vi] as bigint, i + 1));
  }
  return seededShuffle(edges, keys.slice(20, 20 + n));
}

// ---------------------------------------------------------------------------
// Evidence modes (issue #57): the ts/day surface below the generators.
// Key indices 30..30+n drive the evidence — disjoint from the generators'
// ranges (walk uses 0..n and 16..16+n; arbitrary uses 0..2n and 20..20+n).
// ---------------------------------------------------------------------------

type EvidenceMode = "none" | "ts" | "day" | "mixed";

/**
 * Day pool mixing yearless "MM-DD" and year-full "YYYY-MM-DD" forms that
 * COLLIDE on the shared (month, day) key — 105, 301 and 1231 (the exact #40
 * dates: "12-31"/"2024-12-31" vs "2025-03-01" must rank by month/day alone,
 * never by year). A complete-day graph drawn from this pool exercises the
 * shared dayKey rule with ties and form mixing in one shape.
 */
const DAY_POOL: readonly string[] = ["01-05", "2025-01-05", "03-01", "2025-03-01", "12-31", "2024-12-31"];

/**
 * Attach time evidence to a generated pile (returns a copy; ids unchanged).
 *  - "ts": every alert gets a ts from a 4-value pool — ties are guaranteed
 *    once n ≥ 5, and ties are what the scan-pointer state must survive;
 *  - "day": every alert gets a day from DAY_POOL — complete day evidence in
 *    mixed yearless/year-full forms;
 *  - "mixed": ts on a random subset, alert 0 always bare (so the key is
 *    provably incomplete and pickEvidence must ignore it entirely).
 */
function withEvidence(alerts: readonly NormalisedAlert[], mode: EvidenceMode, keys: readonly number[]): NormalisedAlert[] {
  if (mode === "none") return alerts.slice();
  return alerts.map((a, i) => {
    const copy: NormalisedAlert = { ...a };
    const k = keys[30 + i] ?? 0;
    if (mode === "ts") {
      copy.ts = (k % 4) * 1000;
    } else if (mode === "day") {
      copy.day = DAY_POOL[k % DAY_POOL.length] as string;
    } else if (i > 0 && k % 2 === 0) {
      copy.ts = (k % 4) * 1000; // partial presence: alert 0 never gets a ts
    }
    return copy;
  });
}

// ---------------------------------------------------------------------------
// Oracle: independent recursive enumeration of ALL Eulerian orderings from
// the same deterministic start the production code must use — the d=+1 node
// for an open trail (evidence never matters there); for a circuit, the
// evidence-dependent circuitStartNode rule, replicated with INDEPENDENT key
// math (split-based day key, not reconstruct.dayKey — issue #57).
// ---------------------------------------------------------------------------

/** The oracle's own day key: month*100+day from the "MM-DD" tail. Independent of dayKey(). */
function oracleDayKey(day: string): number {
  const tail = day.split("-").slice(-3); // "2024-12-31" -> ["2024","12","31"]; "12-31" -> ["12","31"]
  const mm = Number.parseInt(tail.length === 3 ? tail[1]! : tail[0]!, 10);
  const dd = Number.parseInt(tail[tail.length - 1]!, 10);
  return mm * 100 + dd;
}

function oracleOrderings(alerts: readonly NormalisedAlert[]): number[][] {
  const out = new Map<bigint, number[]>();
  const degree = new Map<bigint, number>(); // out-degree minus in-degree
  for (let i = 0; i < alerts.length; i++) {
    const a = alerts[i] as NormalisedAlert;
    const list = out.get(a.balanceBefore);
    if (list) list.push(i);
    else out.set(a.balanceBefore, [i]);
    degree.set(a.balanceBefore, (degree.get(a.balanceBefore) ?? 0) + 1);
    degree.set(a.balanceAfter, (degree.get(a.balanceAfter) ?? 0) - 1);
  }

  let start: bigint | undefined;
  let endpoints = 0; // nodes with d = ±1
  for (const [v, d] of degree) {
    if (d === 1) {
      endpoints++;
      start = v;
    } else if (d === -1) {
      endpoints++;
    } else if (d !== 0) {
      return []; // |d| >= 2: no trail covers every edge, from anywhere
    }
  }
  if (endpoints === 1) return []; // a +1 without a -1 (or vice versa)
  if (start === undefined) {
    // Circuit: replicate circuitStartNode's evidence-dependent rule. Ties
    // break by line, exactly as production does (issue #19).
    if (alerts.length > 0 && alerts.every((a) => a.ts !== undefined)) {
      let best = alerts[0] as NormalisedAlert;
      for (const a of alerts) {
        if ((a.ts as number) < (best.ts as number) || (a.ts === best.ts && a.line < best.line))
          best = a;
      }
      start = best.balanceBefore;
    } else if (alerts.length > 0 && alerts.every((a) => a.day !== undefined)) {
      let best = alerts[0] as NormalisedAlert;
      for (const a of alerts) {
        const ka = oracleDayKey(a.day as string);
        const kb = oracleDayKey(best.day as string);
        if (ka < kb || (ka === kb && a.line < best.line)) best = a;
      }
      start = best.balanceBefore;
    } else {
      // No usable time keys: the smallest balance is the least surprising start.
      for (const v of degree.keys()) {
        if (start === undefined || v < start) start = v;
      }
    }
  }

  const used = new Uint8Array(alerts.length);
  const path: number[] = [];
  const orderings: number[][] = [];
  const walk = (node: bigint): void => {
    let advanced = false;
    for (const ei of out.get(node) ?? []) {
      if (used[ei]) continue;
      advanced = true;
      used[ei] = 1;
      path.push(ei);
      walk((alerts[ei] as NormalisedAlert).balanceAfter);
      path.pop();
      used[ei] = 0;
    }
    if (!advanced && path.length === alerts.length) orderings.push(path.slice());
  };
  walk(start as bigint);
  return orderings;
}

function sameSeq(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/**
 * Run countOrderings on `alerts` and cross-check every claim against the
 * oracle. `mode` (issue #57) says which evidence the alerts carry; the
 * evidence assertions only apply when a trail exists — the no-trail branch
 * reports evidence {kind: "none"} and proven=false unconditionally.
 */
function crossCheck(alerts: readonly NormalisedAlert[], mode: EvidenceMode = "none"): void {
  // Property 1, termination: reaching this line means it returned — never
  // threw, never hung — for every generated shape.
  const r = countOrderings(alerts);
  expect(r.kind).toBe("counted"); // ≤ 8 alerts is far under the 5,000 cap
  if (r.kind !== "counted") return;

  const oracle = oracleOrderings(alerts);
  const n = alerts.length;

  // The ordering count agrees with the independent enumeration (cap-aware:
  // at 1,000 the search stops by design and reports the lower bound; with
  // ≤ 8 edges the step budget can never be the binding cap — if it ever
  // fired here, that is a bug and these assertions fail).
  if (oracle.length < 1_000) {
    expect(r.orderingCount).toBe(oracle.length);
    expect(r.searchComplete).toBe(true);
  } else {
    expect(r.orderingCount).toBe(1_000);
    expect(r.searchComplete).toBe(false);
  }
  if (oracle.length === 0) {
    // No trail exists: the module must say so with an empty, unproven result
    // (never a fake single-ordering timeline).
    expect(r.orderingCount).toBe(0);
    expect(r.ambiguous).toBe(false);
    expect(r.timeline).toHaveLength(0);
    expect(r.proven).toBe(false);
  }
  expect(r.ambiguous).toBe(r.orderingCount > 1);
  // Property 3, the uniqueness claim (issue #41): a COMPLETE search that
  // reports not-ambiguous has found exactly one ordering — never a
  // silently-picked favourite among several. Scoped to graphs where a trail
  // exists: a no-trail graph (degree or connectivity failure) reports 0 via
  // the !startChoice.ok path, pinned by the oracle.length === 0 check.
  if (r.searchComplete && !r.ambiguous && oracle.length > 0) {
    expect(r.orderingCount).toBe(1);
  }

  // Property 2, timeline validity: right length, every alert exactly once,
  // and it actually chains through the balances.
  expect(r.timeline).toHaveLength(oracle.length > 0 ? n : 0);
  expect(new Set(r.timeline.map((a) => a.id)).size).toBe(r.timeline.length);
  for (let i = 0; i + 1 < r.timeline.length; i++) {
    expect(r.timeline[i]!.balanceAfter).toBe(r.timeline[i + 1]!.balanceBefore);
  }

  // The reported timeline is one of the valid orderings the oracle found.
  const index = new Map<string, number>();
  alerts.forEach((a, i) => index.set(a.id, i));
  if (oracle.length > 0) {
    const timelineEdges = r.timeline.map((a) => index.get(a.id) as number);
    expect(oracle.some((o) => sameSeq(o, timelineEdges))).toBe(true);
  }

  // Property 4, divergence honesty. With ≥ 2 orderings, the first position
  // where two orderings differ is exactly the longest common prefix of ALL
  // orderings; alertA must be the chosen edge there, and alertB must be an
  // edge some full ordering really takes at that position (viable by
  // definition — it completes). With ≤ 1 ordering there is no divergence.
  if (oracle.length >= 2) {
    expect(r.firstDivergence).toBeDefined();
    const div = r.firstDivergence;
    if (div === undefined) return;
    let lcp = 0;
    while (lcp < n && oracle.every((o) => o[lcp] === oracle[0]![lcp])) lcp++;
    expect(lcp).toBeLessThan(n);
    expect(div.position).toBe(lcp);
    expect(div.alertA.id).toBe(r.timeline[lcp]!.id);
    const edgeA = index.get(div.alertA.id) as number;
    const edgeB = index.get(div.alertB.id) as number;
    expect(edgeB).not.toBe(edgeA);
    const takenHere = new Set(oracle.map((o) => o[lcp] as number));
    expect(takenHere.has(edgeB)).toBe(true); // genuinely viable at this position
  } else {
    expect(r.firstDivergence).toBeUndefined();
  }

  // Property 5, evidence honesty (issue #57). Only meaningful where a trail
  // exists: the no-trail early return hard-codes evidence {kind: "none"} and
  // proven=false for every mode.
  if (oracle.length > 0) {
    // The evidence key per alert, computed independently of Int64Keys: ts as
    // given; the shared (month, day) number for day forms; -Infinity for a
    // bare alert (comparable to findAgreeing's NEGATIVE_INFINITY seed).
    const keyOf = (a: NormalisedAlert): number =>
      mode === "ts" && a.ts !== undefined ? a.ts
      : mode === "day" && a.day !== undefined ? oracleDayKey(a.day)
      : Number.NEGATIVE_INFINITY;
    const nonDecreasing = (seq: readonly NormalisedAlert[]): boolean =>
      seq.every((a, i) => i === 0 || keyOf(a) >= keyOf(seq[i - 1] as NormalisedAlert));

    if (mode === "ts" || mode === "day") {
      // Complete evidence is always usable on a trail-existing graph.
      expect(r.evidence).toEqual({ kind: mode });
      const agreeing = oracle.some((o) =>
        nonDecreasing(o.map((i) => alerts[i] as NormalisedAlert)),
      );
      // proven is true exactly when an agreeing ordering exists (the
      // findAgreeing branch) OR the ordering is unique-and-complete (the
      // uniqueness branch fires before evidence is even consulted).
      expect(r.proven).toBe(agreeing || (r.orderingCount === 1 && r.searchComplete));
      if (agreeing) {
        // The REPORTED timeline must itself agree with the evidence: a
        // proven=true result backed by complete evidence is non-decreasing
        // by the shared key (issue #40's invariant, now oracled).
        expect(nonDecreasing(r.timeline)).toBe(true);
      }
    } else if (mode === "mixed") {
      // Partial presence: ranks would be incomparable — ignore entirely,
      // exactly like no evidence (pickEvidence's all-every guard).
      expect(r.evidence).toEqual({ kind: "none" });
      expect(r.proven).toBe(r.orderingCount === 1 && r.searchComplete);
    }
  }
}

describe("countOrderings - property: random small multigraphs (issue #41)", () => {
  it("walk-shaped graphs: counts, timeline and divergence match an independent enumeration", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 8 }),
        fc.integer({ min: 2, max: 4 }),
        fc.array(fc.integer({ min: 0, max: 2 ** 31 - 1 }), { minLength: 40, maxLength: 40 }),
        (n, universeSize, keys) => crossCheck(walkAlerts(n, universeSize, keys)),
      ),
      { seed: 0x41dbc7, numRuns: 150 }, // fixed seed (plan rule 4)
    );
  });

  it("arbitrary edge piles: never throws, and agrees with the enumeration whenever a trail exists", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 8 }),
        fc.array(fc.integer({ min: 0, max: 2 ** 31 - 1 }), { minLength: 40, maxLength: 40 }),
        (n, keys) => crossCheck(arbitraryAlerts(n, keys)),
      ),
      { seed: 0x41dbc7, numRuns: 150 }, // fixed seed (plan rule 4)
    );
  });

  it("evidence-bearing graphs: ts (with ties), day (mixed year forms) and mixed presence (issue #57)", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 8 }),
        fc.integer({ min: 2, max: 4 }),
        fc.constantFrom("ts", "day", "mixed"),
        fc.array(fc.integer({ min: 0, max: 2 ** 31 - 1 }), { minLength: 40, maxLength: 40 }),
        (n, universeSize, mode, keys) => crossCheck(withEvidence(walkAlerts(n, universeSize, keys), mode, keys), mode),
      ),
      { seed: 0x41dbc7, numRuns: 150 }, // fixed seed (plan rule 4)
    );
  });

  it("evidence-bearing arbitrary piles: the evidence claims hold whenever a trail exists (issue #57)", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 8 }),
        fc.constantFrom("ts", "day", "mixed"),
        fc.array(fc.integer({ min: 0, max: 2 ** 31 - 1 }), { minLength: 40, maxLength: 40 }),
        (n, mode, keys) => crossCheck(withEvidence(arbitraryAlerts(n, keys), mode, keys), mode),
      ),
      { seed: 0x41dbc7, numRuns: 150 }, // fixed seed (plan rule 4)
    );
  });
});
