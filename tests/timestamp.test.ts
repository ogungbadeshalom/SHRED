import { describe, it, expect } from "vitest";
import { tsCrossCheck } from "../src/timestamp.js";
import type { TsCheckChecked } from "../src/timestamp.js";
import type { NormalisedAlert } from "../src/normalise.js";

// Plan section 7, Step 5 (issue #13): when EVERY alert in a group has a ts,
// sort by ts (ties broken by the balance chain) and compare that order with
// the balance-only reconstruction. A disagreement is TIMESTAMP_CONFLICT and
// BOTH orderings are shown — never one silently preferred.
//
// These unit tests pin the cross-check's contract before report.ts wires it:
//   - undefined when the evidence is incomplete (mixed or missing ts) or the
//     group is empty — mixed keys are incomparable, the same rule
//     circuitStartNode already follows;
//   - the ts order's ties are broken by balance-chain continuity;
//   - breaks (non-chaining steps) split into ALL breaks and STRICT breaks —
//     a break between two alerts sharing one ts is a tie-break artifact, not
//     a timestamp claim, so it must not fire the flag.

let nextLine = 1;
function edge(
  direction: "CR" | "DR",
  amountKobo: bigint,
  balanceBeforeKobo: bigint,
  extra?: { ts?: number },
): NormalisedAlert {
  const balanceAfter =
    direction === "CR" ? balanceBeforeKobo + amountKobo : balanceBeforeKobo - amountKobo;
  const line = nextLine++;
  const a: NormalisedAlert = {
    id: `a${line}`,
    line,
    direction,
    amount: amountKobo,
    balanceAfter,
    balanceBefore: balanceBeforeKobo,
    raw: "",
  };
  if (extra?.ts !== undefined) a.ts = extra.ts;
  return a;
}

/** Assert a checked result and narrow the type for the caller. */
function expectChecked(r: ReturnType<typeof tsCrossCheck>): TsCheckChecked {
  expect(r).toBeDefined();
  expect(r!.kind).toBe("checked");
  if (r === undefined || r.kind !== "checked") throw new Error("expected a checked result");
  return r;
}

/** Ids of a cross-check's ts order, for assertions. */
function orderIds(r: TsCheckChecked): string[] {
  return r.order.map((a) => a.id);
}

describe("tsCrossCheck - evidence completeness", () => {
  it("returns undefined when any alert lacks a ts (mixed keys are incomparable)", () => {
    const withTs = edge("CR", 100n, 100n, { ts: 1000 });
    const withoutTs = edge("CR", 100n, 200n);
    expect(tsCrossCheck([withTs, withoutTs])).toBeUndefined();
  });

  it("returns undefined for an empty group", () => {
    expect(tsCrossCheck([])).toBeUndefined();
  });
});

describe("tsCrossCheck - the ts order and its tie-break", () => {
  it("sorts by ts, not by input order", () => {
    // Input order is the balance chain reversed; ts says otherwise.
    const a1 = edge("CR", 50n, 100n, { ts: 2000 }); // 100 -> 150
    const a2 = edge("DR", 50n, 150n, { ts: 1000 }); // 150 -> 100
    const r = expectChecked(tsCrossCheck([a1, a2]));
    expect(orderIds(r)).toEqual([a2.id, a1.id]);
    // Both steps chain: no break anywhere.
    expect(r.breaks).toEqual([]);
    expect(r.strictBreaks).toEqual([]);
  });

  it("breaks ts ties by balance-chain continuity (successor first)", () => {
    // Two alerts share ts 1000: a1 (100 -> 150) and a2 (150 -> 200). Sorted
    // by ts alone either could lead; the chain says a1's output feeds a2.
    const a1 = edge("CR", 50n, 100n, { ts: 1000 });
    const a2 = edge("CR", 50n, 150n, { ts: 1000 });
    const r = expectChecked(tsCrossCheck([a2, a1]));
    expect(orderIds(r)).toEqual([a1.id, a2.id]);
    expect(r.breaks).toEqual([]);
    expect(r.strictBreaks).toEqual([]);
  });

  it("falls back to input line for ties the chain cannot order (parallel edges)", () => {
    // Two identical-edge alerts (100 -> 200) share ts 1000; neither's output
    // feeds the other, so both are chain-candidates. Smaller line wins.
    const a1 = edge("CR", 100n, 100n, { ts: 1000 });
    const a2 = edge("CR", 100n, 100n, { ts: 1000 });
    const r = expectChecked(tsCrossCheck([a2, a1]));
    expect(orderIds(r)).toEqual([a1.id, a2.id]);
  });
});

describe("tsCrossCheck - breaks and strict breaks", () => {
  it("reports break positions where the ts order stops chaining", () => {
    // 100 -> 150 (ts 1000), 150 -> 200 (ts 3000), 350 -> 300 (ts 2000).
    // ts order: [e1, e3, e2]. e1 lands at 150 but e3 starts at 350: break at
    // 0. e3 lands at 300 but e2 starts at 150: break at 1 — the ts order
    // never chains here, and BOTH jumps are real ts claims.
    const e1 = edge("CR", 50n, 100n, { ts: 1000 }); // 100 -> 150
    const e2 = edge("CR", 50n, 150n, { ts: 3000 }); // 150 -> 200
    const e3 = edge("DR", 50n, 350n, { ts: 2000 }); // 350 -> 300
    const r = expectChecked(tsCrossCheck([e1, e2, e3]));
    expect(orderIds(r)).toEqual([e1.id, e3.id, e2.id]);
    expect(r.breaks).toEqual([0, 1]); // after positions 0 and 1 (0-based)
    expect(r.strictBreaks).toEqual([0, 1]); // every pair differs in ts
  });

  it("does NOT count a break inside an equal-ts run as a strict break", () => {
    // Degenerate: EVERY alert shares one ts. The chain tie-break (a
    // topological sort of the chain relation) lays out x (100->200) and z
    // (200->300) chained, with y (100->200, parallel to x) placed first by
    // input line: y's output 200 does not feed z's start 200? it does — so
    // the order is [x, z, y] (or [y, z, x]): the break sits between two
    // EQUAL-ts alerts — a tie artifact, not a timestamp claim, so
    // strictBreaks stays empty and no flag can fire.
    const x = edge("CR", 100n, 100n, { ts: 1000 });
    const y = edge("CR", 100n, 100n, { ts: 1000 });
    const z = edge("CR", 100n, 200n, { ts: 1000 });
    const r = expectChecked(tsCrossCheck([x, y, z]));
    // Kahn: x and y are chain-free (smallest line first), z comes after both
    // of its feeders. x lands at 200, y starts at 100: one break — between
    // two EQUAL-ts alerts.
    expect(orderIds(r)).toEqual([x.id, y.id, z.id]);
    expect(r.breaks).toEqual([0]); // x lands at 200, y starts at 100
    expect(r.strictBreaks).toEqual([]); // equal ts: not a real contradiction
  });
});
