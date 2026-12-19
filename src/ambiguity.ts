// ambiguity.ts — plan section 7, Step 3: bounded ambiguity counting.
//
// After reconstruct.ts proves a single Eulerian trail EXISTS, this module
// asks the honesty question: is that trail the ONLY one? Several distinct
// alert orders can chain through the same balances (parallel edges, repeated
// loops). The vision rule says: never silently pick one of several valid
// histories — count the alternatives with a bounded backtracking search and
// flag AMBIGUOUS when more than one fits, showing the first position where
// two orderings diverge.
//
// Bounds (issue #12): only groups of at most MAX_AMBIGUITY_EDGES edges are
// analysed; the search stops at MAX_ORDERINGS orderings or STEP_BUDGET
// search steps, whichever comes first. A hit bound reports "at least N"
// and never hangs. Zero runtime dependencies; pure and deterministic.

import type { NormalisedAlert } from "./normalise.js";
import { buildGraph, dayKey, eulerianStart, type EdgeGraph } from "./reconstruct.js";

/** Groups above this edge count skip counting entirely (issue #12). */
export const MAX_AMBIGUITY_EDGES = 5_000;
/** Stop the search once this many distinct valid orderings are found. */
export const MAX_ORDERINGS = 1_000;
/** Stop the search after this many search steps (~2M per the plan). */
export const STEP_BUDGET = 2_000_000;

/** Where the first two differing orderings part ways. */
export type Divergence = {
  /** 0-based index into the timeline. */
  position: number;
  /** The alert the chosen (deterministic) ordering takes here. */
  alertA: NormalisedAlert;
  /** The alert an alternative ordering takes here instead. */
  alertB: NormalisedAlert;
};

/** What ts/day evidence was used to pick the reported ordering, if any. */
export type Evidence = { kind: "ts" } | { kind: "day" } | { kind: "none" };

/** The group was analysed and a result counted (possibly "at least N"). */
export type AmbiguityCounted = {
  kind: "counted";
  /** One valid ordering, chosen deterministically (or by ts/day evidence). */
  timeline: NormalisedAlert[];
  /** True when more than one distinct valid ordering exists. */
  ambiguous: boolean;
  /**
   * Distinct orderings found: an exact count when searchComplete, otherwise
   * a lower bound ("at least N").
   */
  orderingCount: number;
  /** False when a cap was hit — orderingCount is then only a lower bound. */
  searchComplete: boolean;
  /** Set iff ambiguous: the first alert position where two orderings differ. */
  firstDivergence?: Divergence;
  /** Which evidence chose the reported timeline ("none" = not proven). */
  evidence: Evidence;
  /** True iff the reported ordering is proven (unique, or ts/day agrees). */
  proven: boolean;
};

/** The group was too big to analyse (plan cap). */
export type AmbiguitySkipped = {
  kind: "skipped";
  /** Edge count that exceeded the cap. */
  edges: number;
};

/**
 * The step budget cut the search before even ONE full ordering was found
 * (issue #40): a "counted" result must always carry a complete timeline, and
 * there is nothing to show here — the result names the cap that fired
 * instead. Distinct from "skipped" (edge-count cap) so callers can tell the
 * two bounds apart.
 */
export type AmbiguityBudgetCut = {
  kind: "budget_cut";
  /** Edge count of the group whose search was cut. */
  edges: number;
};

export type AmbiguityResult = AmbiguityCounted | AmbiguitySkipped | AmbiguityBudgetCut;

/** Tunable caps. Production callers use the defaults; tests may tighten them. */
export type AmbiguityOptions = {
  /** Override the default step budget (STEP_BUDGET). */
  stepBudget?: number;
  /** Override the default ordering cap (MAX_ORDERINGS). */
  maxOrderings?: number;
};

/**
 * Cap check first (issue #12): only groups of at most MAX_AMBIGUITY_EDGES
 * edges are analysed; bigger groups return skipped and say so.
 */
export function countOrderings(
  alerts: readonly NormalisedAlert[],
  options: AmbiguityOptions = {},
): AmbiguityResult {
  if (alerts.length > MAX_AMBIGUITY_EDGES) {
    return { kind: "skipped", edges: alerts.length };
  }
  return countOrderingsBounded(alerts, options);
}

// ---------------------------------------------------------------------------
// The bounded backtracking search. State: the used-edge bitset plus the
// explicit stack; a leaf (every edge used) is one distinct valid ordering.
// ---------------------------------------------------------------------------

type Frame = { node: bigint; enterEdge: number; ptr: number };

/**
 * Depth-first enumeration of Eulerian orderings, bounded.
 *
 * Each stack frame carries its OWN scan pointer: the same node can sit on
 * the stack several times (the trail revisits it), and a shared per-node
 * cursor would corrupt ancestor scans on backtrack and undercount.
 *
 * Determinism: out-edges are tried in input order, so the first ordering
 * found is a stable function of the input alone.
 */
function searchOrderings(
  alerts: readonly NormalisedAlert[],
  graph: EdgeGraph,
  start: bigint,
  maxOrderings: number,
  stepBudget: number,
): { firstOrdering: number[]; count: number; complete: boolean } {
  const { outAdj } = graph;
  const used = new Uint8Array(alerts.length);
  const path: number[] = [];
  const stack: Frame[] = [{ node: start, enterEdge: -1, ptr: 0 }];

  let count = 0;
  let complete = true;
  let steps = 0;
  let firstOrdering: number[] | undefined;

  while (stack.length > 0) {
    steps++;
    if (steps > stepBudget) {
      complete = false;
      break;
    }
    const frame = stack[stack.length - 1] as Frame;
    const outs = outAdj.get(frame.node);

    let advanced = false;
    if (outs) {
      while (frame.ptr < outs.length) {
        const ei = outs[frame.ptr] as number;
        frame.ptr += 1;
        if (!used[ei]) {
          used[ei] = 1;
          path.push(ei);
          const a = alerts[ei] as NormalisedAlert;
          stack.push({ node: a.balanceAfter, enterEdge: ei, ptr: 0 });
          advanced = true;
          break;
        }
      }
    }

    if (!advanced) {
      // Dead end or completion: this frame contributed path's last edge.
      stack.pop();
      if (frame.enterEdge >= 0) {
        const ei = frame.enterEdge;
        if (path.length === alerts.length) {
          count += 1;
          if (firstOrdering === undefined) firstOrdering = path.slice();
          if (count >= maxOrderings) {
            complete = false;
            path.pop();
            used[ei] = 0;
            break;
          }
        }
        path.pop();
        used[ei] = 0;
      }
    }
  }

  return { firstOrdering: firstOrdering ?? [], count, complete };
}

/**
 * First alert position where two orderings differ, by viability walk.
 *
 * Walk the deterministic ordering edge by edge. At each position, if the
 * current node has another UNUSED out-edge besides the chosen one, test
 * whether taking it still admits an Eulerian completion (degree condition +
 * reachability over the remaining edges). The first position with a viable
 * alternative is exactly the first position where two full orderings
 * diverge: a viable alternative has a completion, i.e. a second ordering,
 * and any earlier-diverging pair would have shown up as a viable
 * alternative at that earlier position.
 *
 * Each viability test is O(remaining edges); the walk stops at the first
 * hit, so the whole walk is at most O(E^2) and typically O(E).
 */
function firstDivergence(
  alerts: readonly NormalisedAlert[],
  graph: EdgeGraph,
  order: readonly number[],
  start: bigint,
): { position: number; edgeA: number; edgeB: number } | undefined {
  const used = new Uint8Array(alerts.length);
  let node = start;
  for (let k = 0; k < order.length; k++) {
    const chosen = order[k] as number;
    // used[] marks exactly the prefix order[0..k-1] — the consumed edges.
    const outs = graph.outAdj.get(node) ?? [];
    for (const alt of outs) {
      if (alt === chosen || used[alt]) continue;
      // Take `alt` instead of `chosen` here: can the remaining edges
      // (everything except the prefix and alt) still form one trail?
      used[alt] = 1;
      const viable = hasCompletion(alerts, graph, (alerts[alt] as NormalisedAlert).balanceAfter, used);
      used[alt] = 0;
      if (viable) {
        return { position: k, edgeA: chosen, edgeB: alt };
      }
    }
    used[chosen] = 1;
    node = (alerts[chosen] as NormalisedAlert).balanceAfter;
  }
  return undefined;
}

/**
 * Can one trail, starting at `from`, cover every edge NOT marked used?
 *
 * Necessary and sufficient (classical Euler conditions, applied to the
 * remaining multigraph): no node with |out-in| >= 2; the +1 node (if any)
 * is `from` and there is at most one -1 node; every node with remaining
 * edges is reachable from `from` along remaining edges.
 */
function hasCompletion(
  alerts: readonly NormalisedAlert[],
  graph: EdgeGraph,
  from: bigint,
  used: Uint8Array,
): boolean {
  const outDeg = new Map<bigint, number>();
  const inDeg = new Map<bigint, number>();
  let remaining = 0;
  for (let i = 0; i < alerts.length; i++) {
    if (used[i]) continue;
    remaining++;
    const a = alerts[i] as NormalisedAlert;
    outDeg.set(a.balanceBefore, (outDeg.get(a.balanceBefore) ?? 0) + 1);
    inDeg.set(a.balanceAfter, (inDeg.get(a.balanceAfter) ?? 0) + 1);
  }
  if (remaining === 0) return true; // nothing left: the ordering just completed

  let plus = 0;
  let minus = 0;
  const nonzero = new Set<bigint>();
  for (const v of graph.nodes) {
    const d = (outDeg.get(v) ?? 0) - (inDeg.get(v) ?? 0);
    if (d === 1) {
      plus++;
      nonzero.add(v);
    } else if (d === -1) {
      minus++;
      nonzero.add(v);
    } else if (d !== 0) {
      return false; // |d| >= 2: no trail can cover the rest
    } else if ((outDeg.get(v) ?? 0) > 0) {
      nonzero.add(v); // balanced node that still has edges must be visited
    }
  }
  // The trail starts at `from`: the only allowed +1 is `from` itself.
  if (plus > 1 || minus > 1) return false;
  if (plus === 1 && !(outDeg.get(from) ?? 0)) {
    return false; // the +1 node must be the current node
  }

  // Reachability from `from` over remaining edges (iterative BFS).
  const seen = new Set<bigint>([from]);
  const queue: bigint[] = [from];
  for (let qi = 0; qi < queue.length; qi++) {
    const v = queue[qi] as bigint;
    for (const ei of graph.outAdj.get(v) ?? []) {
      if (used[ei]) continue;
      const w = (alerts[ei] as NormalisedAlert).balanceAfter;
      if (!seen.has(w)) {
        seen.add(w);
        queue.push(w);
      }
    }
  }
  for (const v of nonzero) {
    if (!seen.has(v)) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Time evidence (ts or day): pick an ordering that agrees with it.
// ---------------------------------------------------------------------------

/**
 * Which time evidence the whole group shares. Only a COMPLETE key (every
 * alert has ts, or every alert has day) is usable — mixing timestamped and
 * untimestamped alerts would rank incomparable keys (same rule as
 * circuitStartNode in reconstruct.ts).
 */
function pickEvidence(alerts: readonly NormalisedAlert[]): Evidence {
  if (alerts.every((a) => a.ts !== undefined)) return { kind: "ts" };
  if (alerts.every((a) => a.day !== undefined)) return { kind: "day" };
  return { kind: "none" };
}

/**
 * Day string to a comparable number. The year is NOT part of the key (issue
 * #40, the #16 rule): both "MM-DD" and "YYYY-MM-DD" map to MMDD via
 * reconstruct.ts's shared dayKey, so "09-30" and "2025-01-01" rank by month/
 * day alone — a year-full date never outranks a yearless form through an
 * accidental numeric comparison (20241231 > 1231). Within one group every
 * day comes from parse.ts shape-validated input, so the key is finite.
 */
function daySortKey(day: string): number {
  const k = dayKey(day);
  return k.mm * 100 + k.dd;
}

/**
 * Find an ordering that agrees with the time evidence: its alert sequence
 * must be non-decreasing by ts (or day). Day-only evidence is coarse
 * (within-day order is unknowable), so non-decreasing is the strongest
 * claim made. Backtracking with evidence pruning; same step budget.
 *
 * Returns the EDGE INDICES of the agreeing ordering (issue #40: the caller
 * both displays it and walks it for firstDivergence, so it must keep its
 * index form), or undefined when no ordering agrees or a cap stops the
 * search.
 */
function findAgreeing(
  alerts: readonly NormalisedAlert[],
  graph: EdgeGraph,
  start: bigint,
  evidence: Evidence,
  stepBudget: number,
): number[] | undefined {
  const keys = new Int64Keys(alerts, evidence);

  const used = new Uint8Array(alerts.length);
  const path: number[] = [];
  const stack: Frame[] = [{ node: start, enterEdge: -1, ptr: 0 }];
  let steps = 0;
  let found: number[] | undefined;

  while (stack.length > 0 && found === undefined) {
    steps++;
    if (steps > stepBudget) break;
    const frame = stack[stack.length - 1] as Frame;
    const outs = graph.outAdj.get(frame.node);

    let advanced = false;
    if (outs) {
      while (frame.ptr < outs.length) {
        const ei = outs[frame.ptr] as number;
        frame.ptr += 1;
        if (used[ei]) continue;
        // Prune: the partial order must stay non-decreasing by the key.
        const prev = path.length > 0 ? keys.get(path[path.length - 1] as number) : Number.NEGATIVE_INFINITY;
        if (keys.get(ei) < prev) continue;
        used[ei] = 1;
        path.push(ei);
        const a = alerts[ei] as NormalisedAlert;
        stack.push({ node: a.balanceAfter, enterEdge: ei, ptr: 0 });
        advanced = true;
        break;
      }
    }

    if (!advanced) {
      stack.pop();
      if (frame.enterEdge >= 0) {
        const ei = frame.enterEdge;
        if (path.length === alerts.length) found = path.slice();
        path.pop();
        used[ei] = 0;
      }
    }
  }

  if (found === undefined) return undefined;
  return found;
}

/** Numeric sort key per alert for the active evidence kind (NaN = absent). */
class Int64Keys {
  private keys: Float64Array;
  constructor(alerts: readonly NormalisedAlert[], evidence: Evidence) {
    this.keys = new Float64Array(alerts.length);
    for (let i = 0; i < alerts.length; i++) {
      const a = alerts[i] as NormalisedAlert;
      if (evidence.kind === "ts" && a.ts !== undefined) this.keys[i] = a.ts;
      else if (evidence.kind === "day" && a.day !== undefined) this.keys[i] = daySortKey(a.day);
      else this.keys[i] = Number.NaN;
    }
  }
  get(i: number): number {
    return this.keys[i] as number;
  }
}

// ---------------------------------------------------------------------------
// Top-level analysis for one account group.
// ---------------------------------------------------------------------------

function countOrderingsBounded(
  alerts: readonly NormalisedAlert[],
  options: AmbiguityOptions = {},
): AmbiguityResult {
  const maxOrderings = options.maxOrderings ?? MAX_ORDERINGS;
  const stepBudget = options.stepBudget ?? STEP_BUDGET;
  if (alerts.length === 0) {
    return {
      kind: "counted",
      timeline: [],
      ambiguous: false,
      orderingCount: 1,
      searchComplete: true,
      evidence: { kind: "none" },
      proven: true,
    };
  }

  const graph = buildGraph(alerts);
  const startChoice = eulerianStart(alerts, graph);
  if (!startChoice.ok) {
    // Not a single trail — Step 4 territory (gaps); nothing to count here.
    // The flag stays false so #6's aggregation never sees a fake AMBIGUOUS.
    return {
      kind: "counted",
      timeline: [],
      ambiguous: false,
      orderingCount: 0,
      searchComplete: true,
      evidence: { kind: "none" },
      proven: false,
    };
  }

  const search = searchOrderings(alerts, graph, startChoice.start, maxOrderings, stepBudget);

  // A budget cut before the FIRST leaf found nothing to show (issue #40): a
  // counted result must always carry one complete timeline, so this case is
  // its own kind, never "counted" with timeline: [].
  if (search.firstOrdering.length === 0) {
    // Only reachable when the search was cut before any leaf: a graph that
    // passes eulerianStart always has at least one Eulerian ordering.
    return { kind: "budget_cut", edges: alerts.length };
  }

  // ---- Choose the ordering to report --------------------------------------
  const evidence = pickEvidence(alerts);
  // The edge indices of the ordering we report (and display) — kept in index
  // form so the divergence walk below runs on exactly this sequence (issue
  // #40: the note must describe the timeline that is shown, not a discarded
  // deterministic one).
  let reportedOrder: readonly number[];
  let proven: boolean;

  if (search.count === 1 && search.complete) {
    // Unique AND fully explored: the balances alone prove this order.
    // (count===1 with complete=false means the caps cut the search before
    // a second ordering could be found — uniqueness is NOT proven.)
    reportedOrder = search.firstOrdering;
    proven = true;
  } else if (evidence.kind === "none") {
    // Deterministic choice — say plainly that it is not proven.
    reportedOrder = search.firstOrdering;
    proven = false;
  } else {
    const agreed = findAgreeing(alerts, graph, startChoice.start, evidence, stepBudget);
    if (agreed) {
      reportedOrder = agreed;
      proven = true; // the reported order agrees with the available evidence
    } else {
      // No ordering agrees with the evidence (or the search was capped):
      // report the deterministic choice, not proven.
      reportedOrder = search.firstOrdering;
      proven = false;
    }
  }
  const timeline = reportedOrder.map((i) => alerts[i] as NormalisedAlert);

  const ambiguous = search.count > 1;
  const result: AmbiguityCounted = {
    kind: "counted",
    timeline,
    ambiguous,
    orderingCount: search.count,
    searchComplete: search.complete,
    evidence,
    proven,
  };
  if (ambiguous) {
    // Walk the REPORTED ordering (issue #40): the viability walk in
    // firstDivergence works on any valid ordering, and position/alertA must
    // line up with the timeline the CLI actually displays.
    const div = firstDivergence(alerts, graph, reportedOrder, startChoice.start);
    if (div) {
      result.firstDivergence = {
        position: div.position,
        alertA: alerts[div.edgeA] as NormalisedAlert,
        alertB: alerts[div.edgeB] as NormalisedAlert,
      };
    }
  }
  return result;
}
