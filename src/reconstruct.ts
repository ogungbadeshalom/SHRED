// reconstruct.ts — rebuild the ordered timeline from balance edges.
//
// Issue #4 scope: plan section 7, Steps 1–2 only. Each alert is a directed
// edge balanceBefore -> balanceAfter in a multigraph whose nodes are balances.
// A single trail covering every edge exists iff the degree condition holds
// (at most one node with d=+1, at most one with d=-1, all others 0) and all
// edges are connected. Hierholzer's algorithm builds the trail ITERATIVELY:
// a recursive version overflows the call stack around 10k edges, and the plan
// demands 100k edges reconstruct in a few seconds (plan section 9).

import type { NormalisedAlert } from "./normalise.js";

/** Flags a reconstruction can raise (Step 2 raises only START_UNKNOWN). */
export type ReconstructFlag = "START_UNKNOWN";

export type TrailResult = {
  kind: "trail";
  /** Alerts in rebuilt chronological order — every input alert exactly once. */
  timeline: NormalisedAlert[];
  flags: ReconstructFlag[];
};

export type NoTrailResult = {
  kind: "no_trail";
  /** Human-readable reason no single trail exists (gaps are Saturday's work). */
  reason: string;
};

export type ReconstructResult = TrailResult | NoTrailResult;

/**
 * Group alerts by their acct tag (plan section 7): each tag is its own group,
 * alerts without a tag form one group under the undefined key. Different
 * accounts are never mixed — a shared balance in two accounts would corrupt
 * both histories.
 */
export function groupByAcct(
  alerts: readonly NormalisedAlert[],
): Map<string | undefined, NormalisedAlert[]> {
  const groups = new Map<string | undefined, NormalisedAlert[]>();
  for (const a of alerts) {
    const list = groups.get(a.acct);
    if (list) list.push(a);
    else groups.set(a.acct, [a]);
  }
  return groups;
}

/** Out-degree minus in-degree at a node. */
type Degrees = { out: number; in: number };

/**
 * The alert multigraph (plan section 7, Step 1): nodes are balances (bigint),
 * edges are the alerts themselves. Adjacency holds edge indices so parallel
 * edges (identical balances, different alerts) stay distinct. Shared with
 * ambiguity.ts, which re-analyses the same graph to count orderings.
 */
export type EdgeGraph = {
  outAdj: Map<bigint, number[]>;
  inCount: Map<bigint, number>;
  nodes: Set<bigint>;
};

/** Build the edge graph and in/out degree tables for one account group. */
export function buildGraph(alerts: readonly NormalisedAlert[]): EdgeGraph {
  const outAdj = new Map<bigint, number[]>();
  const inCount = new Map<bigint, number>();
  for (let i = 0; i < alerts.length; i++) {
    const a = alerts[i] as NormalisedAlert;
    const outs = outAdj.get(a.balanceBefore);
    if (outs) outs.push(i);
    else outAdj.set(a.balanceBefore, [i]);
    inCount.set(a.balanceAfter, (inCount.get(a.balanceAfter) ?? 0) + 1);
  }
  const nodes = new Set<bigint>();
  for (const v of outAdj.keys()) nodes.add(v);
  for (const v of inCount.keys()) nodes.add(v);
  return { outAdj, inCount, nodes };
}

/**
 * Step 2 as a standalone check: does a single Eulerian trail exist, and where
 * does it start? Returns the deterministic start node (the d=+1 node for an
 * open trail; the circuit rule for a circuit, with START_UNKNOWN raised).
 * Shared with ambiguity.ts so both modules answer existence identically.
 */
export function eulerianStart(
  alerts: readonly NormalisedAlert[],
  graph: EdgeGraph,
): { ok: true; start: bigint; circuit: boolean; flags: ReconstructFlag[] } | { ok: false; reason: string } {
  const degree = (v: bigint): number =>
    (graph.outAdj.get(v)?.length ?? 0) - (graph.inCount.get(v) ?? 0);

  let startNode: bigint | undefined; // the d=+1 node, when present
  let endNode: bigint | undefined; // the d=-1 node, when present
  let extraEndpoints = false;
  for (const v of graph.nodes) {
    const d = degree(v);
    if (d === 1) {
      if (startNode !== undefined) extraEndpoints = true;
      else startNode = v;
    } else if (d === -1) {
      if (endNode !== undefined) extraEndpoints = true;
      else endNode = v;
    } else if (d !== 0) {
      // |d| >= 2: no Eulerian trail can cover every edge exactly once.
      extraEndpoints = true;
    }
  }
  // A d=+1 without a d=-1 (or vice versa) is also impossible.
  const openTrail = startNode !== undefined && endNode !== undefined;
  const circuit = startNode === undefined && endNode === undefined;
  if (extraEndpoints || (!openTrail && !circuit)) {
    return { ok: false, reason: "balances do not chain into one continuous history (alerts are missing)" };
  }

  // All edges must be connected. Undirected BFS from the first edge's node;
  // iterative on purpose (a recursive DFS hits the same stack limit).
  const firstEdgeNode = (alerts[0] as NormalisedAlert).balanceBefore;
  const undirected = new Map<bigint, bigint[]>();
  for (const a of alerts) {
    const push = (from: bigint, to: bigint) => {
      const list = undirected.get(from);
      if (list) list.push(to);
      else undirected.set(from, [to]);
    };
    push(a.balanceBefore, a.balanceAfter);
    push(a.balanceAfter, a.balanceBefore);
  }
  const seen = new Set<bigint>([firstEdgeNode]);
  const queue: bigint[] = [firstEdgeNode];
  for (let qi = 0; qi < queue.length; qi++) {
    const v = queue[qi] as bigint;
    for (const w of undirected.get(v) ?? []) {
      if (!seen.has(w)) {
        seen.add(w);
        queue.push(w);
      }
    }
  }
  for (const a of alerts) {
    if (!seen.has(a.balanceBefore) || !seen.has(a.balanceAfter)) {
      return {
        ok: false,
        reason: "balances form separate, unconnected histories (alerts are missing between them)",
      };
    }
  }

  if (openTrail) {
    return { ok: true, start: startNode as bigint, circuit: false, flags: [] };
  }
  // Circuit: the balance the account started from is unknowable, so say so.
  return {
    ok: true,
    start: circuitStartNode(alerts, graph.nodes),
    circuit: true,
    flags: ["START_UNKNOWN"],
  };
}

/**
 * Reconstruct one account group (Steps 1–2). Pure and deterministic.
 * An empty group is trivially a (complete, empty) trail.
 */
export function reconstruct(alerts: readonly NormalisedAlert[]): ReconstructResult {
  if (alerts.length === 0) {
    return { kind: "trail", timeline: [], flags: [] };
  }

  // ---- Steps 1–2: graph, degrees, existence, deterministic start ----------
  const graph = buildGraph(alerts);
  const { outAdj } = graph;
  const startChoice = eulerianStart(alerts, graph);
  if (!startChoice.ok) {
    return { kind: "no_trail", reason: startChoice.reason };
  }
  const start = startChoice.start;
  const flags = startChoice.flags;

  // ---- Hierholzer, iterative ----------------------------------------------
  // Edge-index stack frames: (node, edge used to enter that node). When a node
  // has no unused out-edge we pop it and record its entering edge; the edges
  // recorded in reverse form the Eulerian trail. Each edge is consumed exactly
  // once, so the loop is O(edges) overall.
  const nextEdgePointer = new Map<bigint, number>(); // scan position in outAdj[v]
  const used = new Uint8Array(alerts.length);
  const stack: { node: bigint; enterEdge: number }[] = [{ node: start, enterEdge: -1 }];
  const walked: number[] = []; // edge indices, in pop order (reverse of trail)

  while (stack.length > 0) {
    const frame = stack[stack.length - 1] as { node: bigint; enterEdge: number };
    const outs = outAdj.get(frame.node);
    let advanced = false;
    if (outs) {
      let ptr = nextEdgePointer.get(frame.node) ?? 0;
      while (ptr < outs.length) {
        const ei = outs[ptr] as number;
        ptr += 1;
        if (!used[ei]) {
          nextEdgePointer.set(frame.node, ptr);
          used[ei] = 1;
          const a = alerts[ei] as NormalisedAlert;
          stack.push({ node: a.balanceAfter, enterEdge: ei });
          advanced = true;
          break;
        }
      }
      nextEdgePointer.set(frame.node, ptr);
    }
    if (!advanced) {
      stack.pop();
      if (frame.enterEdge >= 0) walked.push(frame.enterEdge);
    }
  }

  if (walked.length !== alerts.length) {
    // Unreachable when the degree + connectivity checks pass; kept as a
    // safety net so a bug can never silently drop alerts.
    return { kind: "no_trail", reason: "internal: trail did not cover every edge" };
  }

  const timeline: NormalisedAlert[] = [];
  for (let i = walked.length - 1; i >= 0; i--) {
    timeline.push(alerts[walked[i] as number] as NormalisedAlert);
  }
  return { kind: "trail", timeline, flags };
}

/**
 * A comparable key for a day string, whatever form parse.ts let through
 * ("MM-DD" or "YYYY-MM-DD"): the last five characters are always "MM-DD",
 * so month/day ordering needs only that suffix. The returned month and day
 * are decimal numbers, so "09-30" vs "2025-01-01" compares chronologically
 * (Jan 1 < Sep 30) — never as raw strings, where "09-30" < "2025-01-01".
 * Shared with ambiguity.ts (issue #40): one day rule for the whole pipeline —
 * a year-full date never outranks a yearless MM-DD by its year.
 */
export function dayKey(day: string): { mm: number; dd: number } {
  return {
    mm: Number.parseInt(day.slice(-5, -3), 10),
    dd: Number.parseInt(day.slice(-2), 10),
  };
}

/**
 * Circuit start (plan section 7, Step 2): earliest alert by ts, else by day,
 * else the smallest balance node. Only a *complete* ts/day key decides —
 * mixing timestamped and untimestamped alerts would rank incomparable keys.
 * Day ordering is chronological by (month, day); a yearless MM-DD and a full
 * date are ranked by their month/day alone (issue #16: "09-30" must not beat
 * "2025-01-01" because of an accidental character comparison). Ties (same ts,
 * or same day key) break by input line, keeping the result deterministic —
 * including in the ts branch (issue #19: strict `<` alone left ts ties to
 * input order, so shuffled input could flip the start node).
 */
function circuitStartNode(
  alerts: readonly NormalisedAlert[],
  nodes: ReadonlySet<bigint>,
): bigint {
  const allTs = alerts.every((a) => a.ts !== undefined);
  if (allTs) {
    let best = alerts[0] as NormalisedAlert;
    for (const a of alerts) {
      if ((a.ts as number) < (best.ts as number) || (a.ts === best.ts && a.line < best.line))
        best = a;
    }
    return best.balanceBefore;
  }
  const allDay = alerts.every((a) => a.day !== undefined);
  if (allDay) {
    let best = alerts[0] as NormalisedAlert;
    for (const a of alerts) {
      const aKey = dayKey(a.day as string);
      const bKey = dayKey(best.day as string);
      const aAfterB = aKey.mm > bKey.mm || (aKey.mm === bKey.mm && aKey.dd > bKey.dd);
      const sameDay = aKey.mm === bKey.mm && aKey.dd === bKey.dd;
      if (!aAfterB && (sameDay ? a.line < best.line : true)) best = a;
    }
    return best.balanceBefore;
  }
  // No usable time keys: the smallest balance is the least surprising start.
  let smallest: bigint | undefined;
  for (const v of nodes) {
    if (smallest === undefined || v < smallest) smallest = v;
  }
  return smallest as bigint;
}
