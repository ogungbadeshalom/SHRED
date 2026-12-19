import { describe, it, expect } from "vitest";
import { parseText } from "../src/parse.js";
import { normalise } from "../src/normalise.js";
import { reconstruct, groupByAcct } from "../src/reconstruct.js";
import type { NormalisedAlert } from "../src/normalise.js";
import type { TrailResult } from "../src/reconstruct.js";

// Build normalised alerts directly: (before) --signed--> (after).
// CR: after = before + amount. DR: after = before - amount.
let nextLine = 1;
function edge(
  direction: "CR" | "DR",
  amountKobo: bigint,
  balanceBeforeKobo: bigint,
  extra?: { ts?: number; day?: string; acct?: string },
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
  if (extra?.acct !== undefined) a.acct = extra.acct;
  return a;
}

/** Shorthand: ids in the expected timeline, e.g. ["a3", "a1", "a2"]. */
function ids(result: TrailResult): string[] {
  return result.timeline.map((e) => e.id);
}

/** Assert a trail and narrow the type for the caller. */
function expectTrail(result: ReturnType<typeof reconstruct>): TrailResult {
  expect(result.kind).toBe("trail");
  if (result.kind !== "trail") throw new Error("expected a trail");
  return result;
}

describe("reconstruct - single trail from shuffled input", () => {
  it("recovers the true order of a shuffled history with unique balances", () => {
    // True history: 100 --+50--> 150 --+20--> 170 --(-30)--> 140 --+10--> 150? no,
    // unique balances required. Use: 100 -> 150 -> 170 -> 140 -> 190.
    const trueOrder = [
      edge("CR", 50n, 100n), // 100 -> 150
      edge("CR", 20n, 150n), // 150 -> 170
      edge("DR", 30n, 170n), // 170 -> 140
      edge("CR", 50n, 140n), // 140 -> 190
    ];
    const shuffled = [trueOrder[2]!, trueOrder[0]!, trueOrder[3]!, trueOrder[1]!];
    const result = expectTrail(reconstruct(shuffled));
    expect(ids(result)).toEqual(trueOrder.map((e) => e.id));
    expect(result.flags).toEqual([]); // open trail, no START_UNKNOWN
  });

  it("orders a two-edge chain with a shared middle balance", () => {
    const first = edge("CR", 10n, 100n); // 100 -> 110
    const second = edge("CR", 10n, 110n); // 110 -> 120
    const result = expectTrail(reconstruct([second, first]));
    expect(ids(result)).toEqual([first.id, second.id]);
  });

  it("handles a single alert", () => {
    const solo = edge("CR", 5n, 100n);
    const result = expectTrail(reconstruct([solo]));
    expect(ids(result)).toEqual([solo.id]);
    expect(result.flags).toEqual([]);
  });

  it("keeps legitimate repeated edges (same balances twice) as distinct trail steps", () => {
    // +500, -500, +500: two identical edges 100->600. Not duplicates; both must appear.
    const e1 = edge("CR", 500n, 100n); // 100 -> 600
    const e2 = edge("DR", 500n, 600n); // 600 -> 100
    const e3 = edge("CR", 500n, 100n); // 100 -> 600 again
    const result = expectTrail(reconstruct([e3, e1, e2]));
    const out = ids(result);
    expect(out).toHaveLength(3);
    expect(new Set(out).size).toBe(3); // every alert used exactly once
    expect(out[0]).toBe(e3.id); // 100 -> 600 must go first (only out-edge at 100)
    // consecutive balances must chain: 100->600->100->600
    expect(result.timeline[0]!.balanceAfter).toBe(result.timeline[1]!.balanceBefore);
    expect(result.timeline[1]!.balanceAfter).toBe(result.timeline[2]!.balanceBefore);
  });
});

// Full-pipeline check (plan §9, "balance exactly zero"): a zero balance is a
// legitimate node, so a history that passes through 0.00 must reconstruct —
// this is where a `balance <= 0` off-by-one upstream would first show up.
describe("reconstruct - zero balance is a valid node", () => {
  it("reconstructs a full pipeline history that hits balance 0.00 mid-way", () => {
    const text = "DR 100.00 0.00\nCR 30.00 30.00\n";
    const { alerts: parsed, errors } = parseText(text);
    expect(errors).toEqual([]);
    const { alerts: clean, problems } = normalise(parsed);
    expect(problems).toEqual([]); // 0.00 must not be flagged NEGATIVE_BALANCE
    const result = expectTrail(reconstruct(clean));
    expect(result.timeline).toHaveLength(2);
    expect(result.flags).toEqual([]);
    expect(result.timeline[0]!.balanceAfter).toBe(0n); // the zero-balance node
    expect(result.timeline[0]!.balanceAfter).toBe(result.timeline[1]!.balanceBefore);
    expect(result.timeline[1]!.balanceAfter).toBe(3_000n); // 30.00 in kobo
  });

  it("reconstructs a single full-withdrawal alert ending at 0.00", () => {
    const text = "DR 500.00 0.00\n";
    const { alerts: parsed, errors } = parseText(text);
    expect(errors).toEqual([]);
    const { alerts: clean, problems } = normalise(parsed);
    expect(problems).toEqual([]);
    const result = expectTrail(reconstruct(clean));
    expect(result.timeline).toHaveLength(1);
    expect(result.timeline[0]!.balanceBefore).toBe(50_000n); // 500.00 in kobo
    expect(result.timeline[0]!.balanceAfter).toBe(0n);
    expect(result.flags).toEqual([]);
  });
});

describe("reconstruct - no single trail becomes gap filling (issue #6)", () => {
  it("fills a disconnected graph with gaps instead of rejecting it", () => {
    // Was: no_trail. Since #6, Step 4 chains the components with dummy gap
    // edges and reports segments + gaps — honest about the missing alerts.
    const comp1 = edge("CR", 10n, 100n); // 100 -> 110
    const comp2 = edge("CR", 10n, 500n); // 500 -> 510
    const result = reconstruct([comp1, comp2]);
    expect(result.kind).toBe("segments");
    if (result.kind !== "segments") return;
    expect(result.gaps).toHaveLength(1);
    expect(result.flags).toContain("ORDER_UNKNOWN");
  });

  it("fills two nodes with d=+1 (two starts) into segments with gaps", () => {
    // 100->110 and 200->210: each component is an open trail; two +1 nodes
    // means one free start plus one paired gap.
    const a = edge("CR", 10n, 100n);
    const b = edge("CR", 10n, 200n);
    const result = reconstruct([a, b]);
    expect(result.kind).toBe("segments");
    if (result.kind !== "segments") return;
    expect(result.gaps).toHaveLength(1);
  });

  it("fills a graph where degrees are impossible (two -1, no +1) into segments", () => {
    // DR edges arriving at 110: 120 --(-10)--> 110 and 100 --(-10)--> 110.
    // Nodes: 110 (d=-2), 120 (+1), 100 (+1). Not a single trail; Step 4
    // repairs with one free -1 unit plus one paired dummy.
    const in1 = edge("DR", 10n, 120n); // 120 -> 110
    const in2 = edge("DR", 10n, 100n); // 100 -> 110
    const result = reconstruct([in1, in2]);
    expect(result.kind).toBe("segments");
    if (result.kind !== "segments") return;
    expect(result.gaps).toHaveLength(1);
    // Every alert still present exactly once.
    expect(result.segments.flatMap((s) => s.alerts)).toHaveLength(2);
  });
});

describe("reconstruct - circuit (all d=0)", () => {
  it("flags START_UNKNOWN and starts at the earliest-ts alert when ts present", () => {
    // Circuit: 100 -> 150 -> 120 -> 100.
    const a = edge("CR", 50n, 100n, { ts: 3000 }); // 100 -> 150
    const b = edge("DR", 30n, 150n, { ts: 1000 }); // 150 -> 120
    const c = edge("DR", 20n, 120n, { ts: 2000 }); // 120 -> 100
    const shuffled = [c, a, b];
    const result = expectTrail(reconstruct(shuffled));
    expect(result.flags).toContain("START_UNKNOWN");
    // Earliest ts = 1000 = alert b (150 -> 120).
    expect(ids(result)).toEqual([b.id, c.id, a.id]);
  });

  it("breaks ts ties by input line: same alerts in two orders give the same start (issue #19)", () => {
    // All-ts circuit where two alerts share the earliest ts (both 1000):
    //   a (line 1): 500 -> 600, ts 1000   b (line 2): 600 -> 500, ts 1000
    // With strict `<` only, the winner of the tie is whoever appears first
    // in the input array, so shuffling flips the start node 500n <-> 600n.
    const a = edge("CR", 100n, 500n, { ts: 1000 }); // 500 -> 600
    const b = edge("DR", 100n, 600n, { ts: 1000 }); // 600 -> 500
    const c = edge("CR", 200n, 500n, { ts: 2000 }); // 500 -> 700
    const d = edge("DR", 200n, 700n, { ts: 3000 }); // 700 -> 500

    // Order 1: [a, b, c, d] — a wins the tie by being first.
    const order1 = expectTrail(reconstruct([a, b, c, d]));
    expect(order1.flags).toContain("START_UNKNOWN");
    expect(order1.timeline[0]!.balanceBefore).toBe(500n);
    expect(ids(order1)).toEqual([a.id, b.id, c.id, d.id]);

    // Order 2: same alerts, [b, a, c, d] — with the bug, b (600) wins instead.
    const order2 = expectTrail(reconstruct([b, a, c, d]));
    expect(order2.timeline[0]!.balanceBefore).toBe(500n); // fails today: 600n
    expect(ids(order2)).toEqual([a.id, b.id, c.id, d.id]);
  });

  it("starts at the smallest balance node when no ts or day exists", () => {
    // Circuit: 500 -> 700 -> 300 -> 500. Smallest node is 300.
    const a = edge("CR", 200n, 500n); // 500 -> 700
    const b = edge("DR", 400n, 700n); // 700 -> 300
    const c2 = edge("CR", 200n, 300n); // 300 -> 500
    const result = expectTrail(reconstruct([a, b, c2]));
    expect(result.flags).toContain("START_UNKNOWN");
    // Start at smallest balance (300) => c2 first, then a, then b.
    expect(ids(result)).toEqual([c2.id, a.id, b.id]);
  });

  it("starts at the earliest day when only day (no ts) is present", () => {
    // Circuit: 100 -> 150 -> 120 -> 100 with day keys.
    const a = edge("CR", 50n, 100n, { day: "11-03" }); // 100 -> 150
    const b = edge("DR", 30n, 150n, { day: "11-01" }); // 150 -> 120
    const c = edge("DR", 20n, 120n, { day: "11-02" }); // 120 -> 100
    // Smallest balance node is 100 (alert a's start), but earliest day is 11-01 (b).
    const result = expectTrail(reconstruct([c, a, b]));
    expect(result.flags).toContain("START_UNKNOWN");
    expect(ids(result)).toEqual([b.id, c.id, a.id]);
  });

  it("compares mixed day forms chronologically, never as raw strings", () => {
    // "09-30" < "2025-01-01" character-wise, but Jan 1 2025 is ten months
    // earlier than (a yearless) Sep 30. Both forms must map to their
    // (month, day) for ordering. Circuit: 100 -> 150 -> 120 -> 100.
    const a = edge("CR", 50n, 100n, { day: "09-30" }); // 100 -> 150
    const b = edge("DR", 30n, 150n, { day: "2025-01-01" }); // 150 -> 120
    const c = edge("DR", 20n, 120n, { day: "2025-06-15" }); // 120 -> 100
    const result = expectTrail(reconstruct([c, a, b]));
    expect(result.flags).toContain("START_UNKNOWN");
    // Earliest month/day = 01-01 = alert b, then c (06-15), then a (09-30).
    expect(ids(result)).toEqual([b.id, c.id, a.id]);
  });

  it("orders all-YYYY-MM-DD groups by (month, day) too — the year is not part of the key", () => {
    // The issue's fix spec: BOTH day forms map to (month, day); there is no
    // separate year-aware path. So Jan 1 ranks before Dec 31 here and the
    // timeline starts at the Jan 1 alert. Harmless by construction: in a
    // circuit the chosen start only rotates the cycle, and START_UNKNOWN is
    // flagged either way (the starting balance is unknowable).
    const a = edge("CR", 50n, 100n, { day: "2025-01-01" }); // 100 -> 150
    const b = edge("DR", 30n, 150n, { day: "2024-12-31" }); // 150 -> 120
    const c = edge("DR", 20n, 120n, { day: "2025-03-01" }); // 120 -> 100
    const result = expectTrail(reconstruct([a, b, c]));
    expect(result.flags).toContain("START_UNKNOWN");
    // Earliest (month, day) = 01-01 = alert a, then the cycle: b, then c.
    expect(ids(result)).toEqual([a.id, b.id, c.id]);
  });

  it("gap filling: the free start uses (month, day), not the year (issue #62)", () => {
    // Same rule as the circuit case above, in Step 4's free start/end choice.
    // Surplus nodes 100 and 210. The old year-aware key ranked d's
    // 2024-12-31 (20241231) BEFORE a's 2025-03-01 (20250301), so the walk
    // started at 210, ran the Dec segment first and printed the Mar segment
    // after it as PROVEN — backwards by the #16/#40 month/day rule. With
    // the shared (month, day) key a (03-01) starts: segment 0 is a, then
    // the gap, then d.
    const a = edge("CR", 50n, 100n, { day: "2025-03-01" }); // 100 -> 150
    const d = edge("CR", 40n, 210n, { day: "2024-12-31" }); // 210 -> 250
    const r = reconstruct([a, d]);
    expect(r.kind).toBe("segments");
    if (r.kind !== "segments") return;
    // Mar then Dec: non-decreasing by (month, day), so the order is proven.
    expect(r.flags).not.toContain("ORDER_UNKNOWN");
    // Input order [a, d] pins the assertion against the old key, whose
    // year-aware choice started at 210 and produced segments [d], [a] with
    // the gap pointing the other way.
    expect(r.segments[0]!.alerts.map((x) => x.id)).toEqual([a.id]);
    expect(r.segments[1]!.alerts.map((x) => x.id)).toEqual([d.id]);
    expect(r.gaps[0]!.net).toBe(60n); // 150 -> 210, not 250 -> 100
  });
});

describe("reconstruct - grouping by acct", () => {
  it("separates two interleaved accounts into distinct groups", () => {
    const acct1 = [
      edge("CR", 50n, 100n, { acct: "1111" }),
      edge("CR", 20n, 150n, { acct: "1111" }),
    ];
    const acct2 = [
      edge("CR", 50n, 900n, { acct: "2222" }),
      edge("CR", 20n, 950n, { acct: "2222" }),
    ];
    const untagged = [edge("CR", 5n, 10n)];
    const groups = groupByAcct([...acct2, ...untagged, ...acct1]);
    expect(groups.size).toBe(3);
    expect(groups.get("1111")!.map((e) => e.id)).toEqual(acct1.map((e) => e.id));
    expect(groups.get("2222")!.map((e) => e.id)).toEqual(acct2.map((e) => e.id));
    // Untagged alerts form their own group under the undefined key.
    expect(groups.get(undefined)).toEqual(untagged);
  });
});

describe("reconstruct - performance (no stack overflow)", () => {
  // Loose ceiling on purpose (plan §9: "100,000 alerts in a few seconds"):
  // local runs take ~2s, but a slow CI runner can take several times that, and
  // a tight wall-clock bound inside npm test is how perf tests flake. 30s is
  // an order of magnitude over local time yet still catches a genuine O(n²)
  // regression, which would need minutes. The [perf] tag lets you target or
  // skip this test with --testNamePattern. The chain-correctness assertions
  // below are unconditional and always run.
  it("reconstructs a 100,000-edge chain iteratively [perf]", () => {
    // Chain 0 -> 1 -> 2 -> ... using unique balances in kobo: balance i = i+1 kobo.
    // Each step: CR 1 kobo from balance i. Amounts of 1 kobo are valid.
    const N = 100_000;
    const alerts: NormalisedAlert[] = [];
    for (let i = 0; i < N; i++) {
      alerts.push(edge("CR", 1n, BigInt(i)));
    }
    // Shuffle deterministically (no Math.random): reverse then interleave.
    const shuffled = alerts
      .slice()
      .sort((x, y) => (x.line % 7) - (y.line % 7) || x.line - y.line);
    const t0 = performance.now();
    const result = expectTrail(reconstruct(shuffled));
    const ms = performance.now() - t0;
    expect(result.timeline).toHaveLength(N);
    // First alert: balance 0 -> 1; last: 99999 -> 100000.
    expect(result.timeline[0]!.balanceBefore).toBe(0n);
    expect(result.timeline[N - 1]!.balanceAfter).toBe(BigInt(N));
    // Every balance chains: after[i] === before[i+1].
    for (let i = 0; i + 1 < N; i += 1) {
      const here = result.timeline[i]!;
      const next = result.timeline[i + 1]!;
      if (here.balanceAfter !== next.balanceBefore) {
        throw new Error(`chain broken at position ${i}`);
      }
    }
    // Budgeted: loose CI-safe ceiling (see comment above the test).
    expect(ms).toBeLessThan(30_000);
  });
});
