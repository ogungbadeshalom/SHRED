// timestamp.ts — plan section 7, Step 5: the timestamp cross-check.
//
// When EVERY alert in a group carries a ts, the timestamps alone claim an
// order. The balance chain claims another. When the two disagree, the report
// must show both and flag TIMESTAMP_CONFLICT — never silently prefer one
// (plan section 7: "If this disagrees with the balance-only result, flag
// TIMESTAMP_CONFLICT and show both. Do not hide the conflict.").
//
// Pure and deterministic; no runtime dependencies. The caller (report.ts)
// compares this order with the reconstructed timeline and renders both.
//
// Like Step 3's ambiguity count, the check is bounded: groups above
// MAX_TS_CROSSCHECK_EDGES are skipped with a note, so a hostile 100k-alert
// input can never hang the cross-check.

import type { NormalisedAlert } from "./normalise.js";

/** Groups above this alert count skip the cross-check (same bound as Step 3). */
export const MAX_TS_CROSSCHECK_EDGES = 5_000;

/** The cross-check ran: the ts order and the breaks found in it. */
export type TsCheckChecked = {
  kind: "checked";
  /** Every alert exactly once, ordered by ts (ties broken by the chain). */
  order: NormalisedAlert[];
  /**
   * 0-based positions i where order[i].balanceAfter !== order[i+1].balanceBefore
   * — the ts order takes a balance jump the chain cannot explain.
   */
  breaks: number[];
  /**
   * The breaks that carry a REAL timestamp claim: the two alerts around the
   * break have DIFFERENT ts. A break between equal-ts alerts is a tie-break
   * artifact (the timestamps never claimed an order there), so it must not
   * fire TIMESTAMP_CONFLICT.
   */
  strictBreaks: number[];
};

/** The group was too big to cross-check; the report says so. */
export type TsCheckSkipped = {
  kind: "skipped";
  /** Alert count that exceeded the cap. */
  edges: number;
};

export type TsCheckResult = TsCheckChecked | TsCheckSkipped;

/**
 * Step 5 (plan section 7): the timestamp order for one group, or undefined
 * when the cross-check does not apply — empty group, or any alert without a
 * ts (mixing timestamped and untimestamped alerts would rank incomparable
 * keys; the same rule circuitStartNode and Step 3's pickEvidence follow).
 *
 * Tie-break (plan: "sort by ts, break ties by balance chain"): within an
 * equal-ts run, alert X must precede alert Y when X chains into Y
 * (X.balanceAfter === Y.balanceBefore) — a Kahn topological sort of that
 * chain relation, picking the smallest input line whenever several alerts
 * are free. A chain cycle (X and Y chain into each other) is broken at the
 * smallest input line. Runs are capped, so the tie pass stays O(k^2) on a
 * bounded k and the whole check is never quadratic on full-group size.
 */
export function tsCrossCheck(
  alerts: readonly NormalisedAlert[],
): TsCheckResult | undefined {
  if (alerts.length === 0) return undefined;
  // Only a COMPLETE ts key is usable — mixing timestamped and untimestamped
  // alerts would rank incomparable keys (same rule as circuitStartNode).
  if (!alerts.every((a) => a.ts !== undefined)) return undefined;
  if (alerts.length > MAX_TS_CROSSCHECK_EDGES) {
    return { kind: "skipped", edges: alerts.length };
  }

  // Stable ts sort: equal-ts alerts keep their relative (input) order here;
  // the tie passes below reorder each run by chain continuity.
  const sorted = alerts
    .map((a, i) => ({ a, i }))
    .sort((x, y) => {
      const tx = x.a.ts as number;
      const ty = y.a.ts as number;
      return tx < ty ? -1 : tx > ty ? 1 : x.i - y.i;
    })
    .map((e) => e.a);

  const order: NormalisedAlert[] = [];
  let runStart = 0;
  while (runStart < sorted.length) {
    const runTs = (sorted[runStart] as NormalisedAlert).ts as number;
    let runEnd = runStart;
    while (
      runEnd < sorted.length &&
      (sorted[runEnd] as NormalisedAlert).ts === runTs
    ) {
      runEnd += 1;
    }
    if (runEnd - runStart === 1) {
      order.push(sorted[runStart] as NormalisedAlert);
    } else {
      order.push(...tieBreakRun(sorted.slice(runStart, runEnd)));
    }
    runStart = runEnd;
  }

  // Breaks: positions where the ts order stops chaining through balances.
  const breaks: number[] = [];
  const strictBreaks: number[] = [];
  for (let i = 0; i + 1 < order.length; i++) {
    const here = order[i] as NormalisedAlert;
    const next = order[i + 1] as NormalisedAlert;
    if (here.balanceAfter !== next.balanceBefore) {
      breaks.push(i);
      if (here.ts !== next.ts) strictBreaks.push(i);
    }
  }
  return { kind: "checked", order, breaks, strictBreaks };
}

/**
 * Order one equal-ts run so the balance chain is respected wherever the
 * chain actually constrains it: a deterministic Kahn topological sort of the
 * "chains into" relation (X before Y iff X.balanceAfter === Y.balanceBefore),
 * ties broken by input line (the run arrives in input-line order, so the
 * first free candidate is the smallest line). A chain cycle — X and Y chain
 * into each other, the timestamps give no order and neither does the chain —
 * is broken at the smallest input line.
 */
function tieBreakRun(run: readonly NormalisedAlert[]): NormalisedAlert[] {
  const k = run.length;
  // Work in input-line order so "first free candidate" is always the
  // smallest source line (the caller's array order is arbitrary).
  const lined = run
    .map((a, j) => ({ a, j }))
    .sort((x, y) => x.a.line - y.a.line || x.j - y.j)
    .map((e) => e.a);
  // Run indices starting at each balance: the targets of any alert ending there.
  const startsAt = new Map<bigint, number[]>();
  for (let j = 0; j < k; j++) {
    const list = startsAt.get((lined[j] as NormalisedAlert).balanceBefore);
    if (list) list.push(j);
    else startsAt.set((lined[j] as NormalisedAlert).balanceBefore, [j]);
  }
  // In-degree within the run's chain relation.
  const inDeg = new Int32Array(k);
  for (let i = 0; i < k; i++) {
    const targets = startsAt.get((lined[i] as NormalisedAlert).balanceAfter);
    if (targets) {
      for (const j of targets) {
        // amount > 0 means an alert never chains into itself, but stay defensive.
        if (j !== i) inDeg[j]! += 1;
      }
    }
  }

  const placed = new Uint8Array(k);
  const out: NormalisedAlert[] = [];
  for (let n = 0; n < k; n++) {
    let pick = -1;
    for (let j = 0; j < k; j++) {
      if (!placed[j] && inDeg[j] === 0) {
        pick = j; // lined is in line order: first free = smallest line
        break;
      }
    }
    if (pick === -1) {
      // Chain cycle: nothing is free. Break it at the smallest input line.
      for (let j = 0; j < k; j++) {
        if (!placed[j]) {
          pick = j;
          break;
        }
      }
    }
    placed[pick] = 1;
    out.push(lined[pick] as NormalisedAlert);
    const targets = startsAt.get((lined[pick] as NormalisedAlert).balanceAfter);
    if (targets) {
      for (const j of targets) {
        if (j !== pick) inDeg[j]! -= 1;
      }
    }
  }
  return out;
}
