// reconstruct.ts — rebuild the ordered timeline from balance edges.
//
// Steps 1–2 (issue #4): each alert is a directed edge balanceBefore ->
// balanceAfter in a multigraph whose nodes are balances. A single trail
// covering every edge exists iff the degree condition holds (at most one node
// with d=+1, at most one with d=-1, all others 0) and all edges are
// connected. Hierholzer's algorithm builds the trail ITERATIVELY: a recursive
// version overflows the call stack around 10k edges, and the plan demands
// 100k edges reconstruct in a few seconds (plan section 9).
//
// Step 4 (issue #6): when no single trail exists, alerts are MISSING. The
// graph is augmented with dummy "gap" edges until an Eulerian trail exists
// again, the trail is walked once, and every dummy edge cuts the trail into
// segments of real alerts separated by gaps. A gap reports the balance it
// jumps (X -> Y) and the net movement Y - X — never individual invented
// transactions. Segment order is only provable with ts/day evidence.

import type { NormalisedAlert } from "./normalise.js";

/**
 * Flags a reconstruction can raise. TIMESTAMP_CONFLICT belongs to Step 5
 * (the ts cross-check) and is declared here so the status aggregation in
 * report.ts already knows the full plan section 8 set; Step 4 never raises it.
 */
export type ReconstructFlag =
  | "START_UNKNOWN"
  | "ORDER_UNKNOWN"
  | "TIMESTAMP_CONFLICT";

export type TrailResult = {
  kind: "trail";
  /** Alerts in rebuilt chronological order — every input alert exactly once. */
  timeline: NormalisedAlert[];
  flags: ReconstructFlag[];
};

/** One gap in the history: a jump from balance `from` to balance `to`. */
export type GapInfo = {
  /** Balance where real alerts stop (the alert that fired last is gone). */
  from: bigint; // kobo
  /** Balance where real alerts resume (the missing alert's end balance). */
  to: bigint; // kobo
  /** to - from: positive = net credit, negative = net debit (kobo). */
  net: bigint;
};

/** One run of real alerts between gaps. */
export type SegmentInfo = {
  /** Real alerts, in rebuilt order. Alerts are only ever input alerts. */
  alerts: NormalisedAlert[];
};

/**
 * Step 4 result: the input did not form one trail, so the history has holes.
 * Segments and gaps ALTERNATE: item 0 is a segment (possibly empty — a gap can
 * start the history), then gap, segment, gap, ... ending with a segment
 * (possibly empty). Concatenating segments' balances through gaps reconstructs
 * the whole span; gaps carry no alerts.
 */
export type SegmentsResult = {
  kind: "segments";
  /** Segments of real alerts in rebuilt order (all segments, even empty ones). */
  segments: SegmentInfo[];
  /** Gaps in trail order, aligned with the segment boundaries. */
  gaps: GapInfo[];
  flags: ReconstructFlag[];
};

export type NoTrailResult = {
  kind: "no_trail";
  /** Human-readable reason no single trail exists (kept for empty input edge cases). */
  reason: string;
};

export type ReconstructResult = TrailResult | SegmentsResult | NoTrailResult;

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
 * Reconstruct one account group (Steps 1–2, then Step 4 when the graph is
 * deficient). Pure and deterministic. An empty group is trivially a
 * (complete, empty) trail.
 */
export function reconstruct(alerts: readonly NormalisedAlert[]): ReconstructResult {
  if (alerts.length === 0) {
    return { kind: "trail", timeline: [], flags: [] };
  }

  // ---- Steps 1–2: graph, degrees, existence, deterministic start ----------
  const graph = buildGraph(alerts);
  const startChoice = eulerianStart(alerts, graph);
  if (startChoice.ok) {
    const walked = walkTrail(graph, alerts.length, alerts, startChoice.start);
    if (walked === undefined) {
      // Unreachable when the degree + connectivity checks pass; kept as a
      // safety net so a bug can never silently drop alerts.
      return { kind: "no_trail", reason: "internal: trail did not cover every edge" };
    }
    const timeline: NormalisedAlert[] = [];
    for (let i = walked.length - 1; i >= 0; i--) {
      timeline.push(alerts[walked[i] as number] as NormalisedAlert);
    }
    return { kind: "trail", timeline, flags: startChoice.flags };
  }

  // ---- Step 4 (issue #6): no single trail -> fill the gaps ----------------
  return fillGaps(alerts, graph);
}

/**
 * Iterative Hierholzer over a graph whose edges are indexed 0..nEdges-1 with
 * out-adjacency in graph.outAdj and edge targets given by targetOf(edgeIndex).
 * Returns edge indices in POP order (reverse of the trail), or undefined if
 * the walk dead-ends before covering every edge (defensive; callers treat it
 * as an internal error).
 */
function walkTrail(
  graph: EdgeGraph,
  nEdges: number,
  alerts: readonly NormalisedAlert[] | undefined,
  start: bigint,
  // For the alert graph, targets come from alerts[i].balanceAfter. The
  // augmented graph exposes targets directly, so callers pass a closure.
  targetOf?: (ei: number) => bigint,
): number[] | undefined {
  const resolve =
    targetOf ??
    ((ei: number) => (alerts as readonly NormalisedAlert[])[ei]!.balanceAfter);
  const { outAdj } = graph;
  // Edge-index stack frames: (node, edge used to enter that node). When a node
  // has no unused out-edge we pop it and record its entering edge; the edges
  // recorded in reverse form the Eulerian trail. Each edge is consumed exactly
  // once, so the loop is O(edges) overall.
  const nextEdgePointer = new Map<bigint, number>(); // scan position in outAdj[v]
  const used = new Uint8Array(nEdges);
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
          stack.push({ node: resolve(ei), enterEdge: ei });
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

  return walked.length === nEdges ? walked : undefined;
}

// ---------------------------------------------------------------------------
// Step 4 (issue #6): gap filling.
// ---------------------------------------------------------------------------

/**
 * One augmented edge: either a real alert (edgeIndex into alerts) or a dummy
 * gap edge (realIndex = -1, gap holds its identity for reporting).
 */
type AugEdge =
  | { real: true; edgeIndex: number }
  | { real: false; from: bigint; to: bigint };

/**
 * The augmented multigraph for gap filling: the real alert edges plus dummy
 * gap edges, sharing ONE index space (alerts first, then dummies). Nodes and
 * out-adjacency match EdgeGraph's shape so walkTrail can run unchanged.
 */
type AugGraph = {
  outAdj: Map<bigint, number[]>;
  nodes: Set<bigint>;
  edges: AugEdge[];
};

/**
 * Degree units needing repair at a node: d(v) = out - in.
 *  - d < 0: |d| outgoing alerts are missing — this node LOST alerts that
 *    fired FROM here (they left this balance and their edge is gone).
 *  - d > 0: |d| incoming alerts are missing — this node GAINED balance by
 *    events whose edges never arrived.
 * One unit of +1 and one of -1 are free: they are simply the true start and
 * end of the history.
 */
type Repair = { deficits: Map<bigint, number>; surpluses: Map<bigint, number> };

/** Compute the repair units per node (plan section 7, step 4). */
function repairUnits(graph: EdgeGraph): Repair {
  const deficits = new Map<bigint, number>();
  const surpluses = new Map<bigint, number>();
  for (const v of graph.nodes) {
    const d = (graph.outAdj.get(v)?.length ?? 0) - (graph.inCount.get(v) ?? 0);
    if (d < 0) deficits.set(v, -d);
    else if (d > 0) surpluses.set(v, d);
  }
  return { deficits, surpluses };
}

/**
 * Deterministic candidate ordering for pairing and start/end choice:
 * ascending balance. BigInt sort is numeric (a Map's insertion order or a
 * default string sort would both leak input order into the result).
 */
function sortedBalances(m: ReadonlyMap<bigint, number>): bigint[] {
  return [...m.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Per-node earliest outgoing and latest incoming key for one evidence kind,
 * computed in ONE pass over the alerts (issue #63: the old per-node rescan
 * made ts/day-keyed gap filling O(V x E) — 12k alerts took 30-40s). Only
 * populated when EVERY alert carries the key (an incomplete key falls back to
 * balance order, same rule as before); `every` is false then and the maps
 * stay empty.
 */
type EvidenceKeys = {
  every: boolean;
  /** balanceBefore -> smallest key among alerts leaving that balance. */
  minOut: Map<bigint, number>;
  /** balanceAfter -> largest key among alerts arriving at that balance. */
  maxIn: Map<bigint, number>;
};

/** Build the per-node key tables in a single O(E) pass (kind first). */
function evidenceKeys(
  alerts: readonly NormalisedAlert[],
  kind: "ts" | "day",
): EvidenceKeys {
  const every = alerts.every((a) => (kind === "ts" ? a.ts !== undefined : a.day !== undefined));
  const minOut = new Map<bigint, number>();
  const maxIn = new Map<bigint, number>();
  if (!every) return { every, minOut, maxIn };
  for (const a of alerts) {
    const ka = kind === "ts" ? (a.ts as number) : dayKeyNum(a.day as string);
    if (Number.isNaN(ka)) return { every: false, minOut: new Map(), maxIn: new Map() };
    const out = minOut.get(a.balanceBefore);
    if (out === undefined || ka < out) minOut.set(a.balanceBefore, ka);
    const inK = maxIn.get(a.balanceAfter);
    if (inK === undefined || ka > inK) maxIn.set(a.balanceAfter, ka);
  }
  return { every, minOut, maxIn };
}

/**
 * Free start choice under complete ts/day evidence: the surplus node whose
 * outgoing alerts start earliest — the true first alert fired from there, so
 * its balance is the best provable history start (plan section 7, step 4:
 * use ts/day to choose pairing and order). Returns undefined when the
 * evidence is incomplete (not every alert carries the key), so callers fall
 * back to balance order. Ties break by smaller balance: deterministic.
 *
 * Keys come precomputed from evidenceKeys (one O(E) pass shared by both
 * lookups), so this is O(V) over the candidate nodes.
 */
function evidenceStart(
  surplusNodes: readonly bigint[],
  keys: EvidenceKeys,
  kind: "ts" | "day",
): bigint | undefined {
  if (!keys.every) return undefined;
  let best: bigint | undefined;
  let bestKey: number | undefined;
  for (const v of surplusNodes) {
    // A surplus node always has an outgoing alert (d = out - in > 0); the
    // lookup is defensive anyway.
    const k = keys.minOut.get(v);
    if (k === undefined) continue;
    if (bestKey === undefined || k < bestKey || (k === bestKey && v < (best as bigint))) {
      best = v;
      bestKey = k;
    }
  }
  return best;
}

/**
 * Free end choice under complete ts/day evidence: the deficit node whose
 * incoming alerts arrive latest — the true last alert landed there. Deficit
 * nodes always have an incoming alert (d < 0 means in > out). Ties break by
 * larger balance: deterministic. O(V) over the candidates (see evidenceStart).
 */
function evidenceEnd(
  deficitNodes: readonly bigint[],
  keys: EvidenceKeys,
  kind: "ts" | "day",
): bigint | undefined {
  if (!keys.every) return undefined;
  let best: bigint | undefined;
  let bestKey: number | undefined;
  for (const v of deficitNodes) {
    const k = keys.maxIn.get(v);
    if (k === undefined) continue;
    if (bestKey === undefined || k > bestKey || (k === bestKey && v > (best as bigint))) {
      best = v;
      bestKey = k;
    }
  }
  return best;
}

/**
 * Day string to a comparable number for Step 4's ts/day evidence. BOTH forms
 * parse.ts lets through map through the shared dayKey to MMDD (issue #62,
 * the #16/#40 rule): "12-31" and "2024-12-31" are the same key, so mixed
 * date forms rank chronologically by (month, day) and a year-full date never
 * outranks a yearless one through its year (20241231 vs 1231 read a Dec
 * circuit as "earlier" than a Jan one). One day rule for the whole pipeline
 * (issue #65): property-verified for the gap-filling path in
 * tests/gaps.property.test.ts. Invalid shapes yield NaN (callers check).
 */
function dayKeyNum(day: string): number {
  const k = dayKey(day);
  return k.mm * 100 + k.dd;
}

/**
 * Pair deficit units to surplus units with dummy gap edges, after setting the
 * free start (one surplus unit) and free end (one deficit unit) aside.
 *
 * Determinism: candidates are visited in ascending balance order on BOTH
 * sides, so the pairing is a pure function of the balances (input order never
 * leaks in). A node can carry several units — it then appears once per unit.
 */
function pairGaps(
  deficits: Map<bigint, number>,
  surpluses: Map<bigint, number>,
  edges: AugEdge[],
): void {
  const froms: bigint[] = [];
  for (const [v, n] of deficits) for (let i = 0; i < n; i++) froms.push(v);
  const tos: bigint[] = [];
  for (const [v, n] of surpluses) for (let i = 0; i < n; i++) tos.push(v);
  froms.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  tos.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  // Units were built 1:1 (deficits total equals surpluses total — every
  // unbalanced node was filed on one side), so zip them.
  const n = Math.min(froms.length, tos.length);
  for (let i = 0; i < n; i++) {
    edges.push({ real: false, from: froms[i] as bigint, to: tos[i] as bigint });
  }
}

/**
 * Connected components over the undirected view of the edges given so far
 * (real alerts plus any dummies already pushed). Isolated nodes (no edges at
 * all) do not appear — callers treat a missing entry as its own component.
 */
function componentsOfEdges(
  edges: readonly AugEdge[],
  alerts: readonly NormalisedAlert[],
): Map<bigint, bigint> {
  const adj = new Map<bigint, bigint[]>();
  const link = (a: bigint, b: bigint) => {
    const la = adj.get(a);
    if (la) la.push(b);
    else adj.set(a, [b]);
    const lb = adj.get(b);
    if (lb) lb.push(a);
    else adj.set(b, [a]);
  };
  const endpoints = (e: AugEdge): [bigint, bigint] =>
    e.real
      ? [(alerts[e.edgeIndex] as NormalisedAlert).balanceBefore, (alerts[e.edgeIndex] as NormalisedAlert).balanceAfter]
      : [e.from, e.to];
  for (const e of edges) {
    const [a, b] = endpoints(e);
    if (a === b) continue; // self-loop links nothing new, but is its own comp
    link(a, b);
  }
  // Self-loops with no other edge still need a component entry.
  for (const e of edges) {
    const [a, b] = endpoints(e);
    if (a === b && !adj.has(a)) adj.set(a, []);
  }

  const comp = new Map<bigint, bigint>();
  for (const v of adj.keys()) {
    if (comp.has(v)) continue;
    const root = v;
    const queue = [v];
    comp.set(v, root);
    for (let qi = 0; qi < queue.length; qi++) {
      const cur = queue[qi] as bigint;
      for (const w of adj.get(cur) ?? []) {
        if (!comp.has(w)) {
          comp.set(w, root);
          queue.push(w);
        }
      }
    }
  }
  return comp;
}

/**
 * The smallest balance of each component (its representative). Used to chain
 * components in a stable order.
 */
function componentReps(comp: ReadonlyMap<bigint, bigint>): bigint[] {
  const best = new Map<bigint, bigint>();
  for (const [v, root] of comp) {
    const cur = best.get(root);
    if (cur === undefined || v < cur) best.set(root, v);
  }
  return [...best.values()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Unused now that chaining is connectivity-driven; kept out of the API. */
function repOf(root: bigint, comp: ReadonlyMap<bigint, bigint>): bigint {
  let rep = root;
  for (const [v, r] of comp) {
    if (r === root && v < rep) rep = v;
  }
  return rep;
}
void repOf;

/**
 * Step 4 driver (plan section 7, step 4): build the augmented graph, walk it
 * with Hierholzer, cut at dummy edges. Pure and deterministic.
 */
function fillGaps(alerts: readonly NormalisedAlert[], graph: EdgeGraph): SegmentsResult {
  const flags: ReconstructFlag[] = [];
  const { deficits, surpluses } = repairUnits(graph);

  // ---- Free start and end (one +1 and one -1 unit each) --------------------
  // The +1 node is the history's true start; the -1 node its true end. When
  // every alert carries ts (or day) the earliest-key candidate is the best
  // provable choice; otherwise the smallest balance start / largest balance
  // end keeps the result deterministic and label the order a best guess.
  let start: bigint | undefined;
  let end: bigint | undefined;
  const surplusNodes = sortedBalances(surpluses);
  const deficitNodes = sortedBalances(deficits);
  if (surplusNodes.length > 0 && deficitNodes.length > 0) {
    // One O(E) pass per kind builds both lookups (issue #63: per-node alert
    // rescans made this O(V x E) on ts/day-keyed gappy groups).
    const tsKeys = evidenceKeys(alerts, "ts");
    const dayKeys = evidenceKeys(alerts, "day");
    const sTs = evidenceStart(surplusNodes, tsKeys, "ts");
    const dTs = evidenceEnd(deficitNodes, tsKeys, "ts");
    if (sTs !== undefined && dTs !== undefined) {
      start = sTs;
      end = dTs;
    } else {
      const sDay = evidenceStart(surplusNodes, dayKeys, "day");
      const dDay = evidenceEnd(deficitNodes, dayKeys, "day");
      if (sDay !== undefined && dDay !== undefined) {
        start = sDay;
        end = dDay;
      } else {
        start = surplusNodes[0];
        end = deficitNodes[deficitNodes.length - 1] as bigint;
      }
    }
    // Consume the free units.
    dec(surpluses, start as bigint);
    dec(deficits, end as bigint);
  }

  // ---- Pair the remaining units into dummy gap edges -----------------------
  const edges: AugEdge[] = alerts.map((a, i) => ({ real: true as const, edgeIndex: i }));
  pairGaps(deficits, surpluses, edges);

  // ---- Chain still-disconnected components ---------------------------------
  // Dummy edges paired by degree can still leave the multigraph disconnected
  // (e.g. two balanced circuits). Chain: end-node -> rep(c1) -> ... -> rep(ck)
  // -> start-node. Each chain edge is a reported gap, which is honest: money
  // cannot teleport between unrelated balance regions without missing alerts.
  const allBalanced = surpluses.size === 0 && deficits.size === 0;
  if (allBalanced) {
    // No free endpoints exist (pure multi-circuit input). Chain every pair of
    // components with an opposed edge pair (c1 -> c2 and c2 -> c1): degree-
    // neutral everywhere, so the all-balanced Eulerian condition survives,
    // and each half reports honestly as a gap there and a gap back. With no
    // provable start, the walk begins at the smallest balance node —
    // START_UNKNOWN, same rule as Step 2's circuit.
    const comp = componentsOfEdges(edges, alerts);
    const reps = componentReps(comp);
    flags.push("START_UNKNOWN");
    for (let i = 0; i + 1 < reps.length; i++) {
      const a = reps[i] as bigint;
      const b = reps[i + 1] as bigint;
      edges.push({ real: false, from: a, to: b });
      edges.push({ real: false, from: b, to: a });
    }
  } else {
    // start/end exist (free units were consumed above).
    const s = start as bigint;
    const e = end as bigint;
    // Pairing edges may already join some components. Compute connectivity
    // over real + pairing edges; chain ONLY the components still apart.
    const comp = componentsOfEdges(edges, alerts);
    const repS = comp.get(s);
    const repE = comp.get(e);
    if (repS === undefined || repE === undefined || repS !== repE) {
      // s's and e's components are still separate (or one is isolated).
      // Chain every component not yet joined to s's: e -> rep(c1) -> ...
      // -> rep(ck) -> s. Each chain edge is a reported gap (money cannot
      // teleport between unrelated balance regions without missing alerts).
      const reps = componentReps(comp);
      const repSx = repS ?? s; // an isolated node is its own component
      const chain = reps.filter((r) => {
        const cr = comp.get(r) ?? r;
        return cr !== repSx && cr !== repE;
      });
      let prev = e;
      for (const r of chain) {
        edges.push({ real: false, from: prev, to: r });
        prev = r;
      }
      edges.push({ real: false, from: prev, to: s });
    } else {
      // s and e already share a component — but other components may still
      // dangle. Splice each dangling component in with an opposed edge pair
      // (c -> x and x -> c): net degree change at every node is ZERO, so the
      // Eulerian condition is preserved, and each half reports honestly as a
      // gap there and a gap back.
      const reps = componentReps(comp);
      const anchor = s;
      for (const r of reps) {
        const cr = comp.get(r) ?? r;
        if (cr === repS) continue;
        edges.push({ real: false, from: r, to: anchor });
        edges.push({ real: false, from: anchor, to: r });
      }
    }
  }

  // ---- Build the augmented graph and run Hierholzer ------------------------
  const aug = buildAugGraph(edges, alerts);
  const walked = walkTrail(
    { outAdj: aug.outAdj, inCount: new Map(), nodes: aug.nodes },
    edges.length,
    undefined,
    augStart(aug, start),
    (ei) => {
      const e = edges[ei] as AugEdge;
      return e.real ? (alerts[e.edgeIndex] as NormalisedAlert).balanceAfter : e.to;
    },
  );
  if (walked === undefined) {
    // Defensive: the degree arithmetic guarantees an Eulerian trail on the
    // augmented graph (every node balanced after repair). If the invariant
    // ever breaks, say so rather than silently returning a wrong history.
    return {
      kind: "segments",
      segments: [],
      gaps: [],
      flags: pushUnique(flags, "ORDER_UNKNOWN"),
    };
  }

  // walked is in reverse pop order; flip it to trail order.
  const trail: AugEdge[] = [];
  for (let i = walked.length - 1; i >= 0; i--) trail.push(edges[walked[i] as number] as AugEdge);

  // ---- Cut the trail at each dummy edge into segments and gaps -------------
  return cutTrail(trail, alerts, flags);
}

/** Decrement one unit of v's count, removing the entry at zero. */
function dec(m: Map<bigint, number>, v: bigint): void {
  const n = m.get(v);
  if (n === undefined) return;
  if (n <= 1) m.delete(v);
  else m.set(v, n - 1);
}

function buildAugGraph(edges: readonly AugEdge[], alerts: readonly NormalisedAlert[]): AugGraph {
  const outAdj = new Map<bigint, number[]>();
  const nodes = new Set<bigint>();
  const push = (from: bigint, ei: number) => {
    const list = outAdj.get(from);
    if (list) list.push(ei);
    else outAdj.set(from, [ei]);
  };
  for (let ei = 0; ei < edges.length; ei++) {
    const e = edges[ei] as AugEdge;
    const from = e.real ? (alerts[e.edgeIndex] as NormalisedAlert).balanceBefore : e.from;
    const to = e.real ? (alerts[e.edgeIndex] as NormalisedAlert).balanceAfter : e.to;
    push(from, ei);
    nodes.add(from);
    nodes.add(to);
  }
  return { outAdj, nodes, edges: [...edges] };
}

/** Start node for the augmented walk: the chosen start, else the first node. */
function augStart(aug: AugGraph, start: bigint | undefined): bigint {
  if (start !== undefined) return start;
  // All-balanced cycle: any node works; smallest keeps it deterministic.
  let smallest: bigint | undefined;
  for (const v of aug.nodes) {
    if (smallest === undefined || v < smallest) smallest = v;
  }
  return smallest as bigint;
}

/** Add only when absent (flags stay a set). */
function pushUnique(flags: ReconstructFlag[], f: ReconstructFlag): ReconstructFlag[] {
  return flags.includes(f) ? flags : [...flags, f];
}

/**
 * Cut the Eulerian trail of the augmented graph at each dummy edge
 * (plan section 7, step 4): between two dummy edges sits one segment of real
 * alerts; each dummy edge becomes one GapInfo. Real edges contribute their
 * alert in trail order; nothing is invented — gap edges carry balances only.
 *
 * ORDER_UNKNOWN (plan: pairing and segment order are only provable with
 * ts/day): without complete evidence, or when the chosen order disagrees
 * with it, the flag goes on. With complete ts (or day) evidence AND a
 * non-decreasing order, the segment order is proven and no flag is raised.
 */
function cutTrail(
  trail: readonly AugEdge[],
  alerts: readonly NormalisedAlert[],
  flags: ReconstructFlag[],
): SegmentsResult {
  const segments: SegmentInfo[] = [];
  const gaps: GapInfo[] = [];
  let current: NormalisedAlert[] = [];

  const flush = () => {
    segments.push({ alerts: current });
    current = [];
  };

  for (const e of trail) {
    if (e.real) {
      current.push(alerts[e.edgeIndex] as NormalisedAlert);
    } else {
      flush();
      gaps.push({ from: e.from, to: e.to, net: e.to - e.from });
    }
  }
  flush();

  // Even index = segment, odd = gap (they alternate by construction).
  const allTs = alerts.every((a) => a.ts !== undefined);
  const allDay = alerts.every((a) => a.day !== undefined);
  if (!orderProven(trail, alerts, allTs ? "ts" : allDay ? "day" : undefined)) {
    flags.push("ORDER_UNKNOWN");
  }

  return { kind: "segments", segments, gaps, flags };
}

/**
 * Is the rebuilt segment order proven? Only when every alert shares a time
 * key AND the segment sequence is non-decreasing by that key (a segment's
 * key is the smallest key among its alerts). Day evidence is coarse, so
 * non-decreasing is the strongest claim made there too.
 */
function orderProven(
  trail: readonly AugEdge[],
  alerts: readonly NormalisedAlert[],
  kind: "ts" | "day" | undefined,
): boolean {
  if (kind === undefined) return false;
  const keyOfAlert = (a: NormalisedAlert): number =>
    kind === "ts" ? (a.ts as number) : dayKeyNum(a.day as string);
  let prev: number | undefined;
  for (const e of trail) {
    if (!e.real) continue;
    const k = keyOfAlert(alerts[e.edgeIndex] as NormalisedAlert);
    if (Number.isNaN(k)) return false;
    if (prev !== undefined && k < prev) return false;
    prev = k;
  }
  return true;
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
