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

describe("dedupe - the survivor carries the richest ts/day (issue #25, bug 2)", () => {
  // sameEvent merges A(ref=X, no ts) with B(ref=X, ts=1000) — ts is only
  // compared when BOTH alerts have it — but the code used to keep the FIRST
  // occurrence and drop the later one, silently losing the timestamp that
  // #13 (timestamp cross-check) and #15 (ts/day ordering) need downstream.
  // The survivor is always the first occurrence (ids stay stable, "duplicate
  // of aN" still names the earlier alert); any ts/day ONLY the dropped copy
  // had is carried over onto it.

  it("carries the later copy's ts onto the kept first occurrence", () => {
    const first = alert("CR", 500_000n, 10_000_000n, { ref: "X" }); // a1, no ts
    const copy = alert("CR", 500_000n, 10_000_000n, { ref: "X", ts: 1_000 }); // a2
    const { kept, removed, possible } = dedupe([first, copy]);
    // The extra is still the later alert, pointing at the kept first one.
    expect(removed).toHaveLength(1);
    expect((removed[0] as { id: string }).id).toBe(copy.id);
    expect((removed[0] as { duplicateOf: string }).duplicateOf).toBe(first.id);
    expect(possible).toEqual([]);
    // The survivor is the first occurrence's id — now WITH the timestamp.
    expect(kept).toHaveLength(1);
    expect((kept[0] as { id: string }).id).toBe(first.id);
    expect((kept[0] as { ts?: number }).ts).toBe(1_000);
  });

  it("carries the later copy's day onto the kept first occurrence", () => {
    const first = alert("DR", 250n, 5_000n, { ref: "X" }); // a1, no day
    const copy = alert("DR", 250n, 5_000n, { ref: "X", day: "03-01" }); // a2
    const { kept, removed } = dedupe([first, copy]);
    expect(removed.map((r) => r.id)).toEqual([copy.id]);
    expect((kept[0] as { id: string }).id).toBe(first.id);
    expect((kept[0] as { day?: string }).day).toBe("03-01");
  });

  it("carries both ts and day when only the later copy has them", () => {
    const first = alert("CR", 700n, 1_700n, { ref: "X" });
    const copy = alert("CR", 700n, 1_700n, { ref: "X", ts: 2_000, day: "2026-03-01" });
    const { kept, removed } = dedupe([first, copy]);
    expect(removed).toHaveLength(1);
    expect((kept[0] as { ts?: number }).ts).toBe(2_000);
    expect((kept[0] as { day?: string }).day).toBe("2026-03-01");
  });

  it("keeps the first occurrence unchanged when it already has the ts", () => {
    const first = alert("CR", 700n, 1_700n, { ref: "X", ts: 1_000 });
    const copy = alert("CR", 700n, 1_700n, { ref: "X" }); // ts-less extra
    const { kept, removed } = dedupe([first, copy]);
    expect(kept).toEqual([first]); // untouched: nothing to carry
    expect(removed.map((r) => r.duplicateOf)).toEqual([first.id]);
  });

  it("does not overwrite the survivor's own ts with a different one", () => {
    // Equal-ts pair: the extra's ts is identical, so the survivor keeps its own.
    const first = alert("CR", 700n, 1_700n, { ref: "X", ts: 1_000 });
    const copy = alert("CR", 700n, 1_700n, { ref: "X", ts: 1_000 });
    const { kept, removed } = dedupe([first, copy]);
    expect(kept).toEqual([first]);
    expect(removed).toHaveLength(1);
  });

  it("after carrying ts, a later same-ref alert with a DIFFERENT ts is a different event", () => {
    // A(no ts) absorbs B's ts=1000. The surviving record now says the event
    // happened at ts=1000, so C(ref=X, ts=2000) is conflicting evidence —
    // same ref, different ts is never merged (plan section 6), and silently
    // dropping it would lose a real event.
    const a = alert("CR", 700n, 1_700n, { ref: "X" }); // a1
    const b = alert("CR", 700n, 1_700n, { ref: "X", ts: 1_000 }); // a2, dropped
    const c = alert("CR", 700n, 1_700n, { ref: "X", ts: 2_000 }); // a3
    const { kept, removed, possible } = dedupe([a, b, c]);
    expect((removed[0] as { id: string }).id).toBe(b.id);
    expect(kept.map((k) => k.id)).toEqual([a.id, c.id]);
    expect((kept[0] as { ts?: number }).ts).toBe(1_000);
    expect((kept[1] as { ts?: number }).ts).toBe(2_000);
    expect(possible).toEqual([]);
  });

  it("after carrying ts, a later same-ref alert with the SAME ts is still a duplicate", () => {
    const a = alert("CR", 700n, 1_700n, { ref: "X" }); // a1
    const b = alert("CR", 700n, 1_700n, { ref: "X", ts: 1_000 }); // a2, dropped
    const c = alert("CR", 700n, 1_700n, { ref: "X", ts: 1_000 }); // a3
    const { kept, removed } = dedupe([a, b, c]);
    expect(kept).toHaveLength(1);
    expect((kept[0] as { id: string }).id).toBe(a.id);
    expect((kept[0] as { ts?: number }).ts).toBe(1_000);
    expect(removed.map((r) => r.id)).toEqual([b.id, c.id]);
    expect(removed.map((r) => r.duplicateOf)).toEqual([a.id, a.id]);
  });

  it("carries day on the no-ref same-ts exact pair too", () => {
    const first = alert("CR", 300n, 900n, { ts: 1_000 }); // no ref, no day
    const copy = alert("CR", 300n, 900n, { ts: 1_000, day: "03-02" });
    const { kept, removed, possible } = dedupe([first, copy]);
    expect(removed).toHaveLength(1);
    expect((kept[0] as { id: string }).id).toBe(first.id);
    expect((kept[0] as { ts?: number }).ts).toBe(1_000);
    expect((kept[0] as { day?: string }).day).toBe("03-02");
    expect(possible).toEqual([]);
  });
});

describe("dedupe - performance (twin lookup is not quadratic) [perf]", () => {
  // Loose CI-safe ceilings, same policy as the reconstruct perf test: local
  // runs of the indexed lookup take well under 1.5s at the plan's 200k cap
  // (measured: 200k identical bare 424ms, 200k distinct refs 1.2s, 200k
  // identical ref'd 499ms), a slow CI runner a few times that — but the OLD
  // bucket.find scan was quadratic (20k identical bare alerts ≈ 7s, 40k ≈
  // 21s, 80k ≈ 126s; measured here: 50k bare = 581s) and would need minutes
  // at 200k. Budgets sit an order of magnitude over healthy runs yet catch
  // the regression. Each shape exercises one index path:
  //   bare     — identical alerts, no ref, no ts (possible-dup list);
  //   ref      — distinct refs, so nothing ever matches (ref index);
  //   ts       — distinct ts, no ref, so nothing ever matches (ts index);
  //   same-ref — 200k copies of ONE ref'd alert: 199,999 exact drops.
  //   mixed    — the worst realistic pile: two big shapes interleaved.

  /** Wall-clock budget per shape, generous for slow CI (see comment above). */
  const BUDGET_MS = 15_000;
  /** Vitest timeout, kept ABOVE the budget so a regression fails on the
   * budget assertion with a clear message, not a silent default-timeout kill. */
  const TEST_TIMEOUT_MS = 60_000;

  function run(
    shape: "bare" | "ref" | "ts" | "same-ref" | "mixed",
    n: number,
  ): { keptCount: number; ms: number } {
    const alerts: NormalisedAlert[] = [];
    for (let i = 0; i < n; i++) {
      const extra =
        shape === "bare"
          ? {} // identical: every alert lands in one bucket, nothing matches
          : shape === "ref"
            ? { ref: `R${i}` } // distinct refs: never a twin
            : shape === "ts"
              ? { ts: i + 1 } // distinct ts, no ref: never a twin
              : shape === "same-ref"
                ? { ref: "SAME" } // identical ref'd copies: all but the first drop
                : i % 2 === 0
                  ? {} // mixed: half bare, half distinct refs, interleaved
                  : { ref: `R${i}` };
      alerts.push(alert("CR", 500n, 1_000_000n, extra));
    }
    const t0 = performance.now();
    const result = dedupe(alerts);
    const ms = performance.now() - t0;
    // Kept/removed counts pin the semantics while the clock runs:
    // bare/ts/ref and mixed: all kept (distinct or possible dups, never dropped);
    // same-ref: exactly one survivor, the rest reported as duplicates of it.
    if (shape === "same-ref") {
      expect(result.kept).toHaveLength(1);
      expect(result.removed).toHaveLength(n - 1);
      expect(result.removed.every((r) => r.duplicateOf === result.kept[0]!.id)).toBe(true);
    } else {
      expect(result.kept).toHaveLength(n);
      expect(result.removed).toEqual([]);
    }
    return { keptCount: result.kept.length, ms };
  }

  it("dedupes 200,000 identical bare alerts within budget [perf]", () => {
    const { ms } = run("bare", 200_000);
    expect(ms).toBeLessThan(BUDGET_MS);
  }, TEST_TIMEOUT_MS);

  it("dedupes 200,000 distinct-ref alerts within budget [perf]", () => {
    const { ms } = run("ref", 200_000);
    expect(ms).toBeLessThan(BUDGET_MS);
  }, TEST_TIMEOUT_MS);

  it("dedupes 200,000 distinct-ts ref-less alerts within budget [perf]", () => {
    const { ms } = run("ts", 200_000);
    expect(ms).toBeLessThan(BUDGET_MS);
  }, TEST_TIMEOUT_MS);

  it("dedupes 200,000 copies of one ref'd alert within budget [perf]", () => {
    const { ms } = run("same-ref", 200_000);
    expect(ms).toBeLessThan(BUDGET_MS);
  }, TEST_TIMEOUT_MS);

  it("dedupes 100k bare + 100k distinct-ref interleaved within budget [perf]", () => {
    const { ms } = run("mixed", 200_000);
    expect(ms).toBeLessThan(BUDGET_MS);
  }, TEST_TIMEOUT_MS);
});

describe("dedupe - empty input", () => {
  it("returns empty everything for no alerts", () => {
    expect(dedupe([])).toEqual({ kept: [], removed: [], possible: [] });
  });
});
