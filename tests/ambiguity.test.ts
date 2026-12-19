import { describe, it, expect } from "vitest";
import { countOrderings } from "../src/ambiguity.js";
import type { NormalisedAlert } from "../src/normalise.js";
import type { AmbiguityCounted } from "../src/ambiguity.js";

// Build normalised alerts directly: (before) --signed--> (after).
// CR: after = before + amount. DR: after = before - amount.
let nextLine = 1;
function edge(
  direction: "CR" | "DR",
  amountKobo: bigint,
  balanceBeforeKobo: bigint,
  extra?: { ts?: number; day?: string },
): NormalisedAlert {
  const balanceAfter =
    direction === "CR" ? balanceBeforeKobo + amountKobo : balanceBeforeKobo - amountKobo;
  const line = nextLine++;
  const a: NormalisedAlert = {
    id: `a${line}`, // unique per alert so id checks are meaningful
    line,
    direction,
    amount: amountKobo,
    balanceAfter,
    balanceBefore: balanceBeforeKobo,
    raw: "",
  };
  if (extra?.ts !== undefined) a.ts = extra.ts;
  if (extra?.day !== undefined) a.day = extra.day;
  return a;
}

/** Assert a counted result and narrow the type for the caller. */
function expectCounted(
  result: ReturnType<typeof countOrderings>,
): AmbiguityCounted {
  expect(result.kind).toBe("counted");
  if (result.kind !== "counted") throw new Error("expected a counted result");
  return result;
}

/** Options for countOrderings: cap overrides for tests of the caps themselves. */
type CountOptions = { stepBudget?: number; maxOrderings?: number };

describe("countOrderings - the named two-valid-orderings case (plan section 9)", () => {
  it("reports AMBIGUOUS for +500, -500, +500 and never picks silently", () => {
    // Two CR edges share the SAME balances (100 -> 600); either can go first.
    // Valid orderings: [up1, down, up2] and [up2, down, up1] — exactly two.
    const up1 = edge("CR", 500n, 100n); // 100 -> 600
    const down = edge("DR", 500n, 600n); // 600 -> 100
    const up2 = edge("CR", 500n, 100n); // 100 -> 600 again
    const r = expectCounted(countOrderings([up1, down, up2]));
    expect(r.ambiguous).toBe(true);
    expect(r.orderingCount).toBe(2);
    expect(r.searchComplete).toBe(true);
    expect(r.firstDivergence?.position).toBe(0);
    expect(r.firstDivergence?.alertA.id).toBe(up1.id);
    expect(r.firstDivergence?.alertB.id).toBe(up2.id);
    // No ts/day evidence: the ordering shown is a deterministic choice, not proven.
    expect(r.proven).toBe(false);
    expect(r.evidence).toEqual({ kind: "none" });
    // The shown timeline is one of the two valid orderings and chains fully.
    const order = r.timeline.map((a) => a.id);
    expect([[up1.id, down.id, up2.id], [up2.id, down.id, up1.id]]).toContainEqual(order);
  });

  it("reports the EARLIEST position where any two orderings differ (circuit with two parallel legs)", () => {
    // Circuit at node 100 with three loops all returning to 100: a/b (via
    // 600), c/d (via 800), e/f (also 800->100). The loops can run in any
    // order, so some ordering starts with c where the chosen one starts
    // with a: the histories already differ at position 0, and that earliest
    // freedom point is what the report must show.
    const a = edge("CR", 500n, 100n); // 100 -> 600
    const b = edge("DR", 500n, 600n); // 600 -> 100
    const c = edge("CR", 700n, 100n); // 100 -> 800
    const d = edge("DR", 700n, 800n); // 800 -> 100
    const e = edge("CR", 300n, 100n); // 100 -> 400
    const f = edge("DR", 300n, 400n); // 400 -> 100
    const r = expectCounted(countOrderings([a, b, c, d, e, f]));
    expect(r.ambiguous).toBe(true);
    expect(r.searchComplete).toBe(true);
    expect(r.firstDivergence?.position).toBe(0);
    expect(r.firstDivergence?.alertA.id).toBe(a.id);
    expect(r.firstDivergence?.alertB.id).toBe(c.id);
    // A full ordering is still shown; it must chain (every step lands where
    // the next starts) and use every alert exactly once.
    expect(r.timeline).toHaveLength(6);
    for (let i = 0; i + 1 < r.timeline.length; i++) {
      expect(r.timeline[i]!.balanceAfter).toBe(r.timeline[i + 1]!.balanceBefore);
    }
  });
});

describe("countOrderings - exactly one ordering (regression guard)", () => {
  it("does not flag AMBIGUOUS when the history is provably unique", () => {
    const a1 = edge("CR", 50n, 100n); // 100 -> 150
    const a2 = edge("CR", 20n, 150n); // 150 -> 170
    const a3 = edge("DR", 30n, 170n); // 170 -> 140
    const r = expectCounted(countOrderings([a3, a1, a2]));
    expect(r.ambiguous).toBe(false);
    expect(r.orderingCount).toBe(1);
    expect(r.searchComplete).toBe(true);
    expect(r.firstDivergence).toBeUndefined();
    // A unique ordering is proven by the balances alone — no ts needed.
    expect(r.proven).toBe(true);
    expect(r.timeline.map((a) => a.id)).toEqual([a1.id, a2.id, a3.id]);
  });
});

describe("countOrderings - caps and budgets (issue #12)", () => {
  it("skips counting for groups above 5,000 edges and says so", () => {
    // 5,001-edge unique chain: valid, but too big to analyse.
    const big: NormalisedAlert[] = [];
    for (let i = 0; i < 5_001; i++) big.push(edge("CR", 1n, BigInt(i)));
    const r = countOrderings(big);
    expect(r.kind).toBe("skipped");
    if (r.kind === "skipped") expect(r.edges).toBe(5_001);
    // Boundary: exactly 5,000 edges IS analysed.
    const atCap = big.slice(0, 5_000);
    const r2 = countOrderings(atCap);
    expect(r2.kind).toBe("counted");
    if (r2.kind === "counted") {
      expect(r2.ambiguous).toBe(false);
      expect(r2.timeline).toHaveLength(5_000);
    }
  });

  it("reports 'at least N' without hanging when the ordering cap is hit", () => {
    // A bubble structure with exponentially many orderings: two identical
    // 2-loops at node 100 give 2 orderings; N of them give N! — with 8
    // loops that is 40,320 > 1,000, so the 1,000-ordering cap must fire
    // and the search must report a lower bound, complete=false.
    const alerts: NormalisedAlert[] = [];
    for (let i = 0; i < 8; i++) {
      const up = edge("CR", BigInt(i + 1) * 2n, 100n); // 100 -> 100+2(i+1)
      const down = edge("DR", BigInt(i + 1) * 2n, BigInt(100 + 2 * (i + 1))); // back to 100
      alerts.push(up, down);
    }
    const t0 = performance.now();
    const r = expectCounted(countOrderings(alerts));
    const ms = performance.now() - t0;
    expect(r.ambiguous).toBe(true);
    expect(r.searchComplete).toBe(false); // cap hit: lower bound only
    expect(r.orderingCount).toBe(1_000); // exactly the cap
    expect(ms).toBeLessThan(5_000); // must not hang
  });

  it("respects the step budget: a small budget on a small graph reports 'at least N'", () => {
    // The ordering cap is unreachable here (2 orderings total), so the ONLY
    // way to stop early is the step budget. A budget of 5 steps cuts the
    // 3-edge search mid-walk: the result must be a lower bound, not exact.
    const up1 = edge("CR", 500n, 100n);
    const down = edge("DR", 500n, 600n);
    const up2 = edge("CR", 500n, 100n);
    const r = expectCounted(countOrderings([up1, down, up2], { stepBudget: 5 }));
    expect(r.searchComplete).toBe(false);
    expect(r.orderingCount).toBeLessThanOrEqual(1);
    expect(r.ambiguous).toBe(false); // only <=1 ordering found within budget
    expect(r.proven).toBe(false);
  });

  it("respects the step budget on a hostile graph and still terminates", () => {
    // A long chain with one huge fan: after the chain, the remaining
    // balanced subgraph forces deep backtracking. 16 parallel loops at the
    // start node give 16! orderings — the step budget (not just the
    // ordering cap) must cut the search. Distinguish the two by making
    // MAX_ORDERINGS unreachable within the first steps: 16! >> 1000, so
    // either cap firing is fine — the point is termination within budget.
    const alerts: NormalisedAlert[] = [];
    for (let i = 0; i < 16; i++) {
      const up = edge("CR", BigInt(i + 1) * 2n, 100n);
      const down = edge("DR", BigInt(i + 1) * 2n, BigInt(100 + 2 * (i + 1)));
      alerts.push(up, down);
    }
    const t0 = performance.now();
    const r = expectCounted(countOrderings(alerts));
    const ms = performance.now() - t0;
    expect(r.ambiguous).toBe(true);
    expect(r.searchComplete).toBe(false);
    expect(ms).toBeLessThan(10_000);
    // orderingCount is a lower bound at or below the cap.
    expect(r.orderingCount).toBeLessThanOrEqual(1_000);
  });
});

describe("countOrderings - ts/day evidence", () => {
  it("chooses the ordering that agrees with ts and marks it proven", () => {
    // Same two-ordering shape as the named case, but with timestamps that
    // pin one of the two orders: up1 before down, down before up2.
    const up1 = edge("CR", 500n, 100n, { ts: 1000 });
    const down = edge("DR", 500n, 600n, { ts: 2000 });
    const up2 = edge("CR", 500n, 100n, { ts: 3000 });
    const r = expectCounted(countOrderings([up2, down, up1]));
    expect(r.ambiguous).toBe(true);
    expect(r.orderingCount).toBe(2);
    // Evidence resolves it: [up1, down, up2].
    expect(r.timeline.map((a) => a.id)).toEqual([up1.id, down.id, up2.id]);
    expect(r.proven).toBe(true);
    expect(r.evidence).toEqual({ kind: "ts" });
    // AMBIGUOUS still stands: more than one balance-valid ordering exists.
  });

  it("chooses the ordering that agrees with day when only day is present", () => {
    const up1 = edge("CR", 500n, 100n, { day: "11-01" });
    const down = edge("DR", 500n, 600n, { day: "11-02" });
    const up2 = edge("CR", 500n, 100n, { day: "11-03" });
    const r = expectCounted(countOrderings([up1, down, up2]));
    expect(r.ambiguous).toBe(true);
    // Day is coarse: [up1, down, up2] is non-decreasing and must be chosen.
    expect(r.timeline.map((a) => a.id)).toEqual([up1.id, down.id, up2.id]);
    expect(r.proven).toBe(true);
    expect(r.evidence).toEqual({ kind: "day" });
  });

  it("reports the deterministic choice as NOT proven when evidence conflicts", () => {
    // Timestamps say up2 first — but no balance-valid ordering can put up2
    // before down AND before up1's return... actually both orderings are
    // [up1, down, up2] and [up2, down, up1]; ts pins up2 first. Make ts
    // conflict with BOTH: impossible here, so instead use ts that violates
    // the chain (down before either up), i.e. no ordering is non-decreasing.
    const up1 = edge("CR", 500n, 100n, { ts: 2000 });
    const down = edge("DR", 500n, 600n, { ts: 1000 }); // down earliest: no valid ordering agrees
    const up2 = edge("CR", 500n, 100n, { ts: 3000 });
    const r = expectCounted(countOrderings([up1, down, up2]));
    expect(r.ambiguous).toBe(true);
    expect(r.proven).toBe(false);
    // Falls back to the deterministic choice: out-edge input order.
    const order = r.timeline.map((a) => a.id);
    expect([[up1.id, down.id, up2.id], [up2.id, down.id, up1.id]]).toContainEqual(order);
  });

  it("does not use ts evidence when only SOME alerts have it", () => {
    // Mixed: up2 has ts, others do not. Evidence must be ignored (mixing
    // timestamped and untimestamped alerts ranks incomparable keys).
    const up1 = edge("CR", 500n, 100n);
    const down = edge("DR", 500n, 600n);
    const up2 = edge("CR", 500n, 100n, { ts: 3000 });
    const r = expectCounted(countOrderings([up1, down, up2]));
    expect(r.ambiguous).toBe(true);
    expect(r.evidence).toEqual({ kind: "none" });
    expect(r.proven).toBe(false);
  });

  it("reports the deterministic choice as NOT proven when DAY evidence conflicts (issue #57)", () => {
    // The day twin of the ts-conflict case above: down carries the earliest
    // day, so NO balance-valid ordering is non-decreasing by the (month,
    // day) key — findAgreeing must return undefined and the result must fall
    // back to the deterministic choice, plainly not proven. Days mix the
    // yearless and year-full forms; their shared (month, day) keys are what
    // count, per the #16 rule.
    const up1 = edge("CR", 500n, 100n, { day: "11-02" });
    const down = edge("DR", 500n, 600n, { day: "2025-11-01" }); // earliest (month, day): no ordering agrees
    const up2 = edge("CR", 500n, 100n, { day: "11-03" });
    const r = expectCounted(countOrderings([up1, down, up2]));
    expect(r.ambiguous).toBe(true);
    expect(r.evidence).toEqual({ kind: "day" });
    expect(r.proven).toBe(false);
    // Falls back to the deterministic choice: out-edge input order.
    const order = r.timeline.map((a) => a.id);
    expect([[up1.id, down.id, up2.id], [up2.id, down.id, up1.id]]).toContainEqual(order);
  });

  it("ranks yearless and year-full days by (month, day), not by year (issue #40, #16 rule)", () => {
    // Same #16 rule circuitStartNode already follows: a yearless "01-05" and
    // a year-full "2025-03-01" are ranked by month/day alone. Keys here:
    // up1 = Jan 5, down = Mar 1, up2 = Dec 31. The ordering [up1, down, up2]
    // IS (month, day)-chronological, so the reported order is proven. The
    // old year-aware key ranked up2 (2024-12-31) BEFORE down (2025-03-01),
    // found no agreeing ordering and said proven=false — a false "not proven".
    const up1 = edge("CR", 500n, 100n, { day: "01-05" });
    const down = edge("DR", 500n, 600n, { day: "2025-03-01" });
    const up2 = edge("CR", 500n, 100n, { day: "2024-12-31" });
    const r = expectCounted(countOrderings([up1, down, up2]));
    expect(r.ambiguous).toBe(true);
    expect(r.orderingCount).toBe(2);
    expect(r.searchComplete).toBe(true);
    expect(r.timeline.map((a) => a.id)).toEqual([up1.id, down.id, up2.id]);
    expect(r.proven).toBe(true);
    expect(r.evidence).toEqual({ kind: "day" });
  });

  it("describes the first divergence of the REPORTED timeline, not another ordering (issue #40)", () => {
    // Input order makes the deterministic walk [up2, down, up1], but ts
    // evidence picks [up1, down, up2] as the reported (displayed) timeline.
    // The divergence note must point at the displayed timeline: position 0,
    // up1 (displayed) vs up2 (alternative) — not up2 vs up1, which describes
    // the discarded deterministic ordering.
    const up2 = edge("CR", 500n, 100n, { ts: 3000 });
    const down = edge("DR", 500n, 600n, { ts: 2000 });
    const up1 = edge("CR", 500n, 100n, { ts: 1000 });
    const r = expectCounted(countOrderings([up2, down, up1]));
    expect(r.ambiguous).toBe(true);
    expect(r.orderingCount).toBe(2);
    expect(r.timeline.map((a) => a.id)).toEqual([up1.id, down.id, up2.id]);
    expect(r.proven).toBe(true);
    expect(r.firstDivergence).toBeDefined();
    expect(r.firstDivergence?.position).toBe(0);
    // alertA is the alert the REPORTED timeline takes at position 0.
    expect(r.firstDivergence?.alertA.id).toBe(up1.id);
    expect(r.firstDivergence?.alertB.id).toBe(up2.id);
  });

  it("never returns a counted result with an empty timeline: budget cut before the first ordering (issue #40)", () => {
    // Two steps cannot reach even the first leaf of the 3-edge circuit, so
    // no ordering was found at all. The result must say so (a distinct kind)
    // instead of kind "counted" carrying an empty timeline.
    const up1 = edge("CR", 500n, 100n);
    const down = edge("DR", 500n, 600n);
    const up2 = edge("CR", 500n, 100n);
    const r = countOrderings([up1, down, up2], { stepBudget: 2 });
    expect(r.kind).toBe("budget_cut");
    if (r.kind === "budget_cut") {
      expect(r.edges).toBe(3);
      expect((r as { timeline?: unknown }).timeline).toBeUndefined();
    }
  });
});
