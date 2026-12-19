import { describe, it, expect } from "vitest";
import {
  reconstruct,
  type SegmentsResult,
  type TrailResult,
} from "../src/reconstruct.js";
import type { NormalisedAlert } from "../src/normalise.js";

// Plan section 7, step 4 (issue #6): when no single Eulerian trail exists,
// alerts are missing. reconstruct() fills the gaps with dummy edges, walks
// the augmented graph once, and cuts the trail at each dummy edge into
// segments of real alerts separated by gaps. A gap reports balances and net
// movement only — individual transactions are never invented.
//
// The named edge cases from plan section 9 live here:
//   - one alert deleted from the middle
//   - three deleted
//   - deleted alerts touching the same balance
//   - first or last alert deleted: NOT detectable -> valid shorter history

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
    id: `a${line}`,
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

function expectSegments(result: ReturnType<typeof reconstruct>): SegmentsResult {
  expect(result.kind).toBe("segments");
  if (result.kind !== "segments") throw new Error("expected segments");
  return result;
}

function expectTrail(result: ReturnType<typeof reconstruct>): TrailResult {
  expect(result.kind).toBe("trail");
  if (result.kind !== "trail") throw new Error("expected a trail");
  return result;
}

/** Every real alert in the segments result, in rebuilt order. */
function alertsOf(r: SegmentsResult): NormalisedAlert[] {
  return r.segments.flatMap((s) => s.alerts);
}

/** True history: 100 -> 150 -> 200 -> 210 -> 250 as CR 50, CR 50, CR 10, CR 40. */
function fullHistory(): NormalisedAlert[] {
  return [
    edge("CR", 50n, 100n), // 100 -> 150
    edge("CR", 50n, 150n), // 150 -> 200
    edge("CR", 10n, 200n), // 200 -> 210
    edge("CR", 40n, 210n), // 210 -> 250
  ];
}

describe("gap filling - one alert deleted from the middle", () => {
  it("cuts the trail into two segments around one gap with the right net", () => {
    const full = fullHistory();
    const missingThird = [full[0]!, full[1]!, full[3]!]; // 200 -> 210 deleted
    const r = expectSegments(reconstruct(missingThird));

    // The cut rule: segments.length === gaps.length + 1 (one gap -> two
    // segments, here 3 alerts then 1 alert).
    expect(r.segments).toHaveLength(2);
    expect(r.gaps).toHaveLength(1);
    const gap = r.gaps[0]!;
    expect(gap.from).toBe(200n);
    expect(gap.to).toBe(210n);
    expect(gap.net).toBe(10n); // net CR 10 = the deleted alert's movement
    // Only input alerts, no invention, all present exactly once.
    expect(alertsOf(r)).toHaveLength(3);
    expect(new Set(alertsOf(r).map((a) => a.id))).toEqual(
      new Set(missingThird.map((a) => a.id)),
    );
    // No ts/day: the order of segments is a flagged best guess.
    expect(r.flags).toContain("ORDER_UNKNOWN");
    expect(r.flags).not.toContain("START_UNKNOWN");
    // Structural chaining: segment ends meet the gap's from/to.
    expect(r.segments[0]!.alerts[r.segments[0]!.alerts.length - 1]!.balanceAfter).toBe(gap.from);
    expect(r.segments[1]!.alerts[0]!.balanceBefore).toBe(gap.to);
  });

  it("reports the net movement as credit or debit from the balance jump", () => {
    // History: 500 -> 700 (CR 200), 700 -> 600 (DR 100), 600 -> 900 (CR 300).
    // Delete the middle DR: kept = [500->700, 600->900]. The gap 700 -> 600
    // DROPS 100 — a missing debit.
    const kept = [edge("CR", 200n, 500n), edge("CR", 300n, 600n)];
    const r = expectSegments(reconstruct(kept));
    expect(r.gaps).toHaveLength(1);
    expect(r.gaps[0]!.from).toBe(700n);
    expect(r.gaps[0]!.to).toBe(600n);
    expect(r.gaps[0]!.net).toBe(-100n); // net DR 100
  });
});

describe("gap filling - three alerts deleted", () => {
  it("merges consecutive deletions and cannot see a deleted LAST alert", () => {
    // History: 100 -> 150 -> 200 -> 250 -> 300 -> 350. Delete edges 2 and 3
    // (consecutive: 150->200, 200->250) and the LAST edge (300->350). The
    // two consecutive holes merge into one gap 150 -> 250; the missing last
    // alert is undetectable by design (plan section 7).
    const full = [
      edge("CR", 50n, 100n), // 100 -> 150
      edge("CR", 50n, 150n), // 150 -> 200   (deleted)
      edge("CR", 50n, 200n), // 200 -> 250   (deleted)
      edge("CR", 50n, 250n), // 250 -> 300
      edge("CR", 50n, 300n), // 300 -> 350   (deleted, last: undetectable)
    ];
    const kept = [full[0]!, full[3]!];
    const r = expectSegments(reconstruct(kept));
    expect(r.gaps).toHaveLength(1);
    expect(r.gaps[0]).toEqual({ from: 150n, to: 250n, net: 100n });
  });

  it("splits gaps per break when three separate middle holes exist", () => {
    // Valid history: 100 -> 150 -> 200 -> 250 -> 300 -> 350 -> 400 -> 450 ->
    // 500. Delete the 2nd, 4th and 6th edges (150->200, 250->300, 350->400):
    // three separate middle holes, none at the ends.
    const full = [
      edge("CR", 50n, 100n), // 100 -> 150
      edge("CR", 50n, 150n), // 150 -> 200  [del 1]
      edge("CR", 50n, 200n), // 200 -> 250
      edge("CR", 50n, 250n), // 250 -> 300  [del 2]
      edge("CR", 50n, 300n), // 300 -> 350
      edge("CR", 50n, 350n), // 350 -> 400  [del 3]
      edge("CR", 50n, 400n), // 400 -> 450
      edge("CR", 50n, 450n), // 450 -> 500
    ];
    const kept = [full[0]!, full[2]!, full[4]!, full[6]!, full[7]!];
    const r = expectSegments(reconstruct(kept));
    expect(r.gaps).toHaveLength(3);
    expect(r.gaps.map((g) => [g.from, g.to, g.net])).toEqual([
      [150n, 200n, 50n],
      [250n, 300n, 50n],
      [350n, 400n, 50n],
    ]);
    // Conservation: amtSum + netSum = last balance - first balance.
    const netSum = r.gaps.reduce((acc, g) => acc + g.net, 0n);
    const alerts = alertsOf(r);
    const amtSum = alerts.reduce(
      (acc, a) => acc + (a.direction === "CR" ? a.amount : -a.amount),
      0n,
    );
    expect(amtSum + netSum).toBe(alerts[alerts.length - 1]!.balanceAfter - alerts[0]!.balanceBefore);
  });
});

describe("gap filling - deleted alerts touching the same balance", () => {
  it("merges two consecutive deletions into one gap (X->Y, Y->Z)", () => {
    // History: 100 -> 150 -> 210 -> 250; delete both middle alerts.
    // The gap jumps straight from 150 to 250.
    const full = [
      edge("CR", 50n, 100n), // 100 -> 150
      edge("CR", 60n, 150n), // 150 -> 210   (deleted)
      edge("CR", 40n, 210n), // 210 -> 250   (deleted)
      edge("CR", 30n, 250n), // 250 -> 280 (tail so the second hole is interior)
    ];
    const kept = [full[0]!, full[3]!];
    const r = expectSegments(reconstruct(kept));
    // Deficits: 150 (-1), 280 (-1); surpluses: 100 (+1), 250 (+1).
    // Free start = smallest surplus 100; free end = largest deficit 280.
    // Remaining pairing: deficit 150 -> surplus 250: one merged gap.
    expect(r.gaps).toHaveLength(1);
    expect(r.gaps[0]!.from).toBe(150n);
    expect(r.gaps[0]!.to).toBe(250n);
    expect(r.gaps[0]!.net).toBe(100n);
  });

  it("reports two gaps when two holes leave the same balance X", () => {
    // History: 450 -> 500 [A], 500 -> 550 [B], 550 -> 610 [C], 610 -> 700 [D],
    // 700 -> 800 [E]. Delete B (500->550) and D (610->700). Both holes touch
    // neither end. Kept: A (450->500), C (550->610), E (700->800).
    // Nodes: 450(+1) 500(-1) 550(+1) 610(-1) 700(+1) 800(-1).
    // deficits {500:1, 610:1, 800:1}; surpluses {450:1, 550:1, 700:1}.
    // Free start 450, free end 800. Pairing: deficit 500 -> surplus 550,
    // deficit 610 -> surplus 700: two gaps, nets +50 and +90.
    const kept = [
      edge("CR", 50n, 450n), // A
      edge("CR", 60n, 550n), // C
      edge("CR", 100n, 700n), // E
    ];
    const r = expectSegments(reconstruct(kept));
    expect(r.gaps).toHaveLength(2);
    const nets = r.gaps.map((g) => g.net).sort((a, b) => (a < b ? -1 : 1));
    expect(nets).toEqual([50n, 90n]);
    // Conservation still holds end to end.
    const netSum = r.gaps.reduce((acc, g) => acc + g.net, 0n);
    const alerts = alertsOf(r);
    const amtSum = alerts.reduce(
      (acc, a) => acc + (a.direction === "CR" ? a.amount : -a.amount),
      0n,
    );
    expect(amtSum + netSum).toBe(alerts[alerts.length - 1]!.balanceAfter - alerts[0]!.balanceBefore);
  });
});

describe("gap filling - first or last alert deleted is NOT detectable", () => {
  it("returns a valid shorter trail when the FIRST alert is deleted (no crash)", () => {
    // Full history 100 -> 150 -> 200 -> 250; drop the first alert. What
    // remains is itself a perfect trail — nothing in the data can show that
    // an alert is missing (plan section 7: known undetectable case).
    const full = fullHistory();
    const r = expectTrail(reconstruct([full[1]!, full[2]!, full[3]!]));
    expect(r.timeline).toHaveLength(3);
    expect(r.flags).toEqual([]);
    // It chains cleanly.
    for (let i = 0; i + 1 < r.timeline.length; i++) {
      expect(r.timeline[i]!.balanceAfter).toBe(r.timeline[i + 1]!.balanceBefore);
    }
  });

  it("returns a valid shorter trail when the LAST alert is deleted (no crash)", () => {
    const full = fullHistory();
    const r = expectTrail(reconstruct([full[0]!, full[1]!, full[2]!]));
    expect(r.timeline).toHaveLength(3);
    expect(r.flags).toEqual([]);
  });
});

describe("gap filling - disconnected components", () => {
  it("chains two balanced circuits with gap edges and flags START_UNKNOWN", () => {
    // Circuit 1: 100 -> 200 -> 100. Circuit 2: 595 -> 600 -> 595.
    const kept = [
      edge("CR", 100n, 100n),
      edge("DR", 100n, 200n),
      edge("CR", 5n, 595n),
      edge("DR", 5n, 600n),
    ];
    const r = expectSegments(reconstruct(kept));
    expect(r.flags).toContain("START_UNKNOWN");
    expect(r.flags).toContain("ORDER_UNKNOWN");
    // Exactly two opposed chain gaps: there and back.
    expect(r.gaps).toHaveLength(2);
    expect(r.gaps[0]!.from).toBe(r.gaps[1]!.to);
    expect(r.gaps[0]!.to).toBe(r.gaps[1]!.from);
    // All four alerts, none invented.
    expect(alertsOf(r)).toHaveLength(4);
  });

  it("does not add spurious chain edges when pairing already joined the components", () => {
    // The gaps demo shape: one open chain with its middle alert deleted.
    // Pairing produces exactly one gap; no second, phantom gap may appear.
    const kept = [
      edge("CR", 6100n, 10500n), // 10500 -> 16600
      edge("DR", 2000n, 15000n), // 15000 -> 13000
      edge("CR", 5000n, 10000n), // 10000 -> 15000
      edge("DR", 1250n, 16600n), // 16600 -> 15350
      edge("CR", 500n, 13000n), // 13000 -> 13500
    ];
    const r = expectSegments(reconstruct(kept));
    expect(r.gaps).toHaveLength(1);
    expect(r.gaps[0]).toEqual({ from: 13500n, to: 10500n, net: -3000n });
  });
});

describe("gap filling - ts/day evidence proves segment order", () => {
  it("does NOT flag ORDER_UNKNOWN when every alert has ts and the order agrees", () => {
    // 100 -> 150 (ts 1) | missing | 210 -> 250 (ts 3): gap between them.
    // The start node (100) carries the earliest outgoing ts, so the free
    // start/end choice and the order both agree with the evidence.
    const a = edge("CR", 50n, 100n, { ts: 1000 }); // 100 -> 150
    const d = edge("CR", 40n, 210n, { ts: 3000 }); // 210 -> 250
    const r = expectSegments(reconstruct([d, a]));
    expect(r.gaps).toHaveLength(1);
    expect(r.gaps[0]!.net).toBe(60n); // 150 -> 210
    expect(r.flags).not.toContain("ORDER_UNKNOWN");
    // Rebuilt order is non-decreasing by ts.
    const alerts = alertsOf(r);
    expect(alerts.map((x) => x.ts)).toEqual([1000, 3000]);
  });

  it("flags ORDER_UNKNOWN when ts evidence is incomplete (some alerts lack ts)", () => {
    const a = edge("CR", 50n, 100n, { ts: 1000 });
    const d = edge("CR", 40n, 210n); // no ts
    const r = expectSegments(reconstruct([a, d]));
    expect(r.flags).toContain("ORDER_UNKNOWN");
  });

  it("uses day evidence the same way", () => {
    const a = edge("CR", 50n, 100n, { day: "11-01" });
    const d = edge("CR", 40n, 210n, { day: "11-03" });
    const r = expectSegments(reconstruct([d, a]));
    expect(r.flags).not.toContain("ORDER_UNKNOWN");
  });

  it("compares mixed yearless/year-full day forms by (month, day), never by year (issue #40 rule, issue #65)", () => {
    // True order r0 < r2 < r4 by (month, day): 01-05, 06-15, 12-31. The
    // middle alert carries a year-full form: a year-sensitive key would rank
    // 20250615 above the yearless 1231 and wrongly flag the proven order.
    const a = edge("CR", 50n, 100n, { day: "01-05" }); // 100 -> 150
    const d = edge("CR", 40n, 210n, { day: "2025-06-15" }); // 210 -> 250
    const e = edge("CR", 60n, 250n, { day: "12-31" }); // 250 -> 310
    const r = expectSegments(reconstruct([e, a, d]));
    expect(r.flags).not.toContain("ORDER_UNKNOWN");
    // Rebuilt order is the (month, day)-non-decreasing one.
    expect(alertsOf(r).map((x) => x.day)).toEqual(["01-05", "2025-06-15", "12-31"]);
  });

  it("a year-end year-full trail stays ORDER_UNKNOWN: coarse days cannot prove across a year boundary", () => {
    // 2024-12-31 then 2025-01-05: chronologically increasing, but the shared
    // day key is (month, day) only — 1231 > 0105 reads as decreasing, so the
    // order is NOT provable. This is the documented coarse-day limitation
    // (README: dates are day-of-year coarse; report warns about year spans).
    const a = edge("CR", 50n, 100n, { day: "2024-12-31" }); // 100 -> 150
    const d = edge("CR", 40n, 210n, { day: "2025-01-05" }); // 210 -> 250
    const e = edge("CR", 60n, 250n, { day: "2025-12-31" }); // 250 -> 310
    const r = expectSegments(reconstruct([e, a, d]));
    expect(r.flags).toContain("ORDER_UNKNOWN");
  });

  it("picks the free start by earliest outgoing ts, not smallest balance (issue #65)", () => {
    // Two disconnected chains -> two surplus nodes (400 and 100) and two
    // deficit nodes (500 and 200). The earliest ts fires from 400, so the
    // evidence-driven start is 400 even though 100 is the smaller balance;
    // the chain runs 400->450->500, GAP 500->100, 100->150->200.
    const c1 = edge("CR", 50n, 400n, { ts: 1000 }); // 400 -> 450
    const c2 = edge("CR", 50n, 450n, { ts: 1500 }); // 450 -> 500
    const a1 = edge("CR", 50n, 100n, { ts: 2000 }); // 100 -> 150
    const a2 = edge("CR", 50n, 150n, { ts: 2500 }); // 150 -> 200
    const r = expectSegments(reconstruct([a1, c2, a2, c1]));
    expect(r.gaps).toHaveLength(1);
    expect(r.gaps[0]).toEqual({ from: 500n, to: 100n, net: -400n });
    // The walk starts at the earliest-ts surplus node and ends at the
    // latest-ts deficit node; the rebuilt order agrees with ts throughout.
    expect(r.flags).not.toContain("ORDER_UNKNOWN");
    expect(r.segments[0]!.alerts.map((x) => x.id)).toEqual([c1.id, c2.id]);
    expect(r.segments[1]!.alerts.map((x) => x.id)).toEqual([a1.id, a2.id]);
  });

  it("flags ORDER_UNKNOWN when the chained segment order runs backwards by (month, day) (issue #62)", () => {
    // Two balanced circuits, chained smallest-balance first. The circuit at
    // 100 is dated late in the year, the one at 500 early — the balance
    // chain forces the trail to run Dec -> Jan, backwards by the pipeline's
    // day rule (issues #16/#40: rank by month/day alone). The year-aware
    // dayKeyNum read 1230 < 20250101 and called the backwards order proven.
    const a1 = edge("CR", 50n, 100n, { day: "12-30" }); // 100 -> 150
    const a2 = edge("DR", 50n, 150n, { day: "12-31" }); // 150 -> 100
    const b1 = edge("CR", 50n, 500n, { day: "2025-01-01" }); // 500 -> 550
    const b2 = edge("DR", 50n, 550n, { day: "2025-01-02" }); // 550 -> 500
    const r = expectSegments(reconstruct([a1, a2, b1, b2]));
    expect(r.flags).toContain("START_UNKNOWN");
    expect(r.flags).toContain("ORDER_UNKNOWN");
  });

  it("rebuilds two gap-separated segments in (month, day) order (issue #62)", () => {
    // Free start/end under complete day evidence: the year-aware dayKeyNum
    // ranked d (2024-12-31 -> 20241231) before a (2025-03-01 -> 20250301),
    // so the walk started at 210 and ran d -> a — Dec before Mar, backwards
    // by the #16/#40 month/day rule — yet printed PROVEN with flags: [].
    const a = edge("CR", 50n, 100n, { day: "2025-03-01" }); // 100 -> 150
    const d = edge("CR", 40n, 210n, { day: "2024-12-31" }); // 210 -> 250
    const r = expectSegments(reconstruct([d, a]));
    expect(r.gaps).toHaveLength(1);
    expect(r.gaps[0]!.net).toBe(60n); // 150 -> 210
    expect(r.segments[0]!.alerts.map((x) => x.id)).toEqual([a.id]);
    expect(r.segments[1]!.alerts.map((x) => x.id)).toEqual([d.id]);
    expect(r.flags).not.toContain("ORDER_UNKNOWN");
  });

  it("does NOT flag ORDER_UNKNOWN when mixed day forms agree by (month, day) (issue #62)", () => {
    // Same #16/#40 rule, agreeing direction: the yearless "03-05" ranks
    // before the year-full "2025-06-01" (Mar 5 < Jun 1) under both keys, so
    // the rebuilt order IS proven. Regression guard for the mixed forms.
    const a = edge("CR", 50n, 100n, { day: "03-05" }); // 100 -> 150
    const d = edge("CR", 40n, 210n, { day: "2025-06-01" }); // 210 -> 250
    const r = expectSegments(reconstruct([d, a]));
    expect(r.gaps).toHaveLength(1);
    expect(r.flags).not.toContain("ORDER_UNKNOWN");
  });
});

describe("gap filling - never invents transactions", () => {
  it("every alert in the result came from the input, exactly once each", () => {
    const kept = [
      edge("CR", 6100n, 10500n),
      edge("DR", 2000n, 15000n),
      edge("CR", 5000n, 10000n),
      edge("DR", 1250n, 16600n),
      edge("CR", 500n, 13000n),
    ];
    const r = expectSegments(reconstruct(kept));
    const got = alertsOf(r).map((a) => a.id).sort();
    const want = kept.map((a) => a.id).sort();
    expect(got).toEqual(want);
    // Gaps carry balances only.
    for (const g of r.gaps) {
      expect(typeof g.from).toBe("bigint");
      expect(typeof g.net).toBe("bigint");
    }
  });
});
