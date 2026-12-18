import { describe, it, expect } from "vitest";
import { normalise } from "../src/normalise.js";
import { dedupe } from "../src/dedupe.js";
import type { NormalisedAlert } from "../src/normalise.js";
import type { ParsedAlert } from "../src/parse.js";

// Build parsed alerts the way parseText would, then normalise so ids a1..aN,
// balanceBefore and final line numbers are exactly what the real pipeline feeds
// dedupe(). dedupe() runs AFTER normalise (spec), so ids are final and
// "duplicate of aN" always names a live alert.
let nextLine = 1;
function alert(
  direction: "CR" | "DR",
  amountKobo: bigint,
  balanceAfterKobo: bigint,
  extra?: Partial<Pick<ParsedAlert, "ts" | "day" | "ref" | "acct">>,
): NormalisedAlert {
  const a: ParsedAlert = {
    id: "a0",
    line: nextLine++,
    direction,
    amount: amountKobo,
    balanceAfter: balanceAfterKobo,
    raw: "",
  };
  if (extra?.ts !== undefined) a.ts = extra.ts;
  if (extra?.day !== undefined) a.day = extra.day;
  if (extra?.ref !== undefined) a.ref = extra.ref;
  if (extra?.acct !== undefined) a.acct = extra.acct;
  return normalise([a]).alerts[0] as NormalisedAlert;
}

describe("dedupe - exact duplicates with ref", () => {
  it("drops an extra alert sharing direction, amount, balanceAfter and ref, reporting 'duplicate of aN'", () => {
    const first = alert("CR", 500_000n, 10_000_000n, { ref: "R1" }); // a1
    const copy = alert("CR", 500_000n, 10_000_000n, { ref: "R1" }); // a2
    const { kept, removed, possible } = dedupe([first, copy]);
    expect(kept).toEqual([first]);
    expect(possible).toEqual([]);
    expect(removed).toHaveLength(1);
    const r = removed[0] as { id: string; line: number; duplicateOf: string };
    expect(r.id).toBe(copy.id); // the extra's own id...
    expect(r.line).toBe(copy.line); // ...and its source line, for the report
    expect(r.duplicateOf).toBe(first.id); // ...points at the kept alert
  });

  it("keeps the FIRST occurrence and chains later copies to it", () => {
    const a1 = alert("DR", 250n, 5_000n, { ref: "X" }); // a1
    const a2 = alert("DR", 250n, 5_000n, { ref: "X" }); // a2
    const a3 = alert("DR", 250n, 5_000n, { ref: "X" }); // a3
    const { kept, removed } = dedupe([a1, a2, a3]);
    expect(kept.map((k) => k.id)).toEqual([a1.id]);
    expect(removed.map((r) => r.id)).toEqual([a2.id, a3.id]);
    // Every extra is a duplicate of the one that was kept, not of each other.
    for (const r of removed) expect(r.duplicateOf).toBe(a1.id);
  });
});

describe("dedupe - possible duplicates (no ref, no ts)", () => {
  it("KEEPS both identical ref-less ts-less alerts and reports them as one group with both lines", () => {
    const a1 = alert("CR", 300n, 900n); // no ref, no ts
    const a2 = alert("CR", 300n, 900n); // identical, nothing to tell them apart
    const { kept, removed, possible } = dedupe([a1, a2]);
    // Never silently drop: both survive.
    expect(kept).toEqual([a1, a2]);
    expect(removed).toEqual([]);
    expect(possible).toHaveLength(1);
    const g = possible[0] as { ids: string[]; lines: number[] };
    expect(g.ids).toEqual([a1.id, a2.id]);
    expect(g.lines).toEqual([a1.line, a2.line]);
  });

  it("does not flag a possible group when ts distinguishes the pair (exact-dup rule instead)", () => {
    // Same everything, same ts, no ref: the plan says "when neither has a
    // ref, same ts" makes them EXACT duplicates — the extras drop.
    const a1 = alert("CR", 300n, 900n, { ts: 1_000 });
    const a2 = alert("CR", 300n, 900n, { ts: 1_000 });
    const { kept, removed, possible } = dedupe([a1, a2]);
    expect(kept).toEqual([a1]);
    expect(removed).toHaveLength(1);
    expect((removed[0] as { duplicateOf: string }).duplicateOf).toBe(a1.id);
    expect(possible).toEqual([]);
  });
});

describe("dedupe - legitimate repeats are never merged", () => {
  // Plan section 6: "+500, -500, +500 gives two identical edges A->B that
  // are NOT duplicates. If ref or ts differs, never merge. Test explicitly."
  it("keeps +500, -500, +500 intact when the two +500 edges carry different refs", () => {
    const plus1 = alert("CR", 500n, 600n, { ref: "FIRST" }); // 100 -> 600
    const minus = alert("DR", 500n, 100n, { ref: "BACK" }); // 600 -> 100
    const plus2 = alert("CR", 500n, 600n, { ref: "SECOND" }); // 100 -> 600 again
    const { kept, removed, possible } = dedupe([plus1, minus, plus2]);
    expect(kept).toEqual([plus1, minus, plus2]);
    expect(removed).toEqual([]);
    expect(possible).toEqual([]);
  });

  it("keeps the repeat when ts differs instead of ref", () => {
    const plus1 = alert("CR", 500n, 600n, { ts: 1_000 });
    const minus = alert("DR", 500n, 100n, { ts: 2_000 });
    const plus2 = alert("CR", 500n, 600n, { ts: 3_000 });
    const { kept, removed, possible } = dedupe([plus1, minus, plus2]);
    expect(kept).toHaveLength(3);
    expect(removed).toEqual([]);
    expect(possible).toEqual([]);
  });

  it("never merges identical alerts whose refs differ", () => {
    const a = alert("DR", 1_000n, 50_000n, { ref: "AAA" });
    const b = alert("DR", 1_000n, 50_000n, { ref: "BBB" });
    const { kept, removed, possible } = dedupe([a, b]);
    expect(kept).toEqual([a, b]);
    expect(removed).toEqual([]);
    expect(possible).toEqual([]);
  });

  it("never merges alerts with the same ref but different ts", () => {
    // Same ref reused on two events is conflicting evidence: never merge.
    const a = alert("DR", 1_000n, 50_000n, { ref: "R", ts: 1_000 });
    const b = alert("DR", 1_000n, 50_000n, { ref: "R", ts: 2_000 });
    const { kept, removed, possible } = dedupe([a, b]);
    expect(kept).toEqual([a, b]);
    expect(removed).toEqual([]);
    expect(possible).toEqual([]);
  });

  it("never merges a ref'd alert with a bare one, even when otherwise identical", () => {
    const withRef = alert("CR", 700n, 1_700n, { ref: "R" });
    const bare = alert("CR", 700n, 1_700n);
    const { kept, removed, possible } = dedupe([withRef, bare]);
    expect(kept).toEqual([withRef, bare]);
    expect(removed).toEqual([]);
    expect(possible).toEqual([]); // ref difference is a discriminator, not a mystery
  });

  it("flags the no-ref/no-ts repeat as POSSIBLE_DUPLICATE (kept, never dropped)", () => {
    // Same +500/-500/+500 pile but with no refs or ts at all: the two +500
    // edges are indistinguishable, so both stay and get flagged.
    const plus1 = alert("CR", 500n, 600n);
    const minus = alert("DR", 500n, 100n);
    const plus2 = alert("CR", 500n, 600n);
    const { kept, removed, possible } = dedupe([plus1, minus, plus2]);
    expect(kept).toHaveLength(3);
    expect(removed).toEqual([]);
    expect(possible).toHaveLength(1);
    expect((possible[0] as { ids: string[] }).ids).toEqual([plus1.id, plus2.id]);
  });
});

describe("dedupe - accounts are never compared", () => {
  it("keeps identical alerts that belong to different acct groups", () => {
    const mine = alert("CR", 100n, 200n, { ref: "R", acct: "1111" });
    const other = alert("CR", 100n, 200n, { ref: "R", acct: "2222" });
    const { kept, removed, possible } = dedupe([mine, other]);
    expect(kept).toEqual([mine, other]);
    expect(removed).toEqual([]);
    expect(possible).toEqual([]);
  });

  it("never flags possible duplicates across acct groups, even with no ref or ts", () => {
    const mine = alert("CR", 100n, 200n, { acct: "1111" });
    const other = alert("CR", 100n, 200n, { acct: "2222" });
    const { kept, removed, possible } = dedupe([mine, other]);
    expect(kept).toEqual([mine, other]);
    expect(removed).toEqual([]);
    expect(possible).toEqual([]); // separate accounts: the pair is not a mystery
  });

  it("still flags possible duplicates within one acct group", () => {
    const a = alert("CR", 100n, 200n, { acct: "1111" });
    const b = alert("CR", 100n, 200n, { acct: "1111" });
    const { kept, possible } = dedupe([a, b]);
    expect(kept).toHaveLength(2);
    expect(possible).toHaveLength(1);
  });
});

describe("dedupe - empty input", () => {
  it("returns empty everything for no alerts", () => {
    expect(dedupe([])).toEqual({ kept: [], removed: [], possible: [] });
  });
});
