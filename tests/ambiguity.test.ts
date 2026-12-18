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
function expectCounted(result: ReturnType<typeof countOrderings>): AmbiguityCounted {
  expect(result.kind).toBe("counted");
  if (result.kind !== "counted") throw new Error("expected a counted result");
  return result;
}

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
