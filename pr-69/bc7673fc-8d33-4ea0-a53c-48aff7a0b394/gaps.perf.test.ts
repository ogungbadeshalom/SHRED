import { describe, it, expect } from "vitest";
import { reconstruct } from "../src/reconstruct.js";
import type { NormalisedAlert } from "../src/normalise.js";

// Issue #63: gap filling on a ts-keyed group is O(V x E). evidenceStart /
// evidenceEnd (src/reconstruct.ts) rescan EVERY alert once per surplus/deficit
// node, so a gappy group with many distinct balances takes ~30s at 12k alerts
// where the identical input without ts takes well under a second (the no-ts
// path bails out before the per-node scans). Plan section 9 demands 100k
// edges in seconds; these budgets follow the repo's loose CI-safe policy
// (see tests/reconstruct.test.ts "[perf]"): several times the fixed runtime,
// yet an order of magnitude under the O(V x E) blowup, which needs minutes.
//
// Shape: one long chain with every 2nd edge deleted -> one surplus + one
// deficit unit per kept alert (the worst case for the per-node alert rescan).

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

function expectSegments(result: ReturnType<typeof reconstruct>) {
  expect(result.kind).toBe("segments");
  if (result.kind !== "segments") throw new Error("expected segments");
  return result;
}

// 40,000-edge chain, every 2nd edge kept: 20,000 alerts in, 19,999 gaps.
// Every even node is a surplus (out 1, in 0), every odd node a deficit —
// 20,000 units each side, so the evidence scans touch 40,000 nodes x 20,000
// alerts. With the bug this needs ~30s+ locally and minutes on a slow runner;
// a single linear pass keeps it around a second.
const N = 40_000;
const KEPT = N / 2;

function gappyInput(withTs: boolean): NormalisedAlert[] {
  const all: NormalisedAlert[] = [];
  for (let i = 0; i < N; i++) {
    all.push(edge("CR", 1n, BigInt(i), withTs ? { ts: i * 1000 } : undefined));
  }
  const kept = all.filter((_, i) => i % 2 === 0);
  // Shuffle deterministically (no Math.random), same policy as the other
  // perf tests: interleave by line.
  return kept.slice().sort((x, y) => (x.line % 7) - (y.line % 7) || x.line - y.line);
}

describe("gap filling - performance (ts-keyed pairing is not O(V x E)) [perf]", () => {
  it("fills gaps on 20,000 ts-keyed alerts within budget [perf]", () => {
    const input = gappyInput(true);
    const t0 = performance.now();
    const r = expectSegments(reconstruct(input));
    const ms = performance.now() - t0;

    // Correctness is unconditional: every kept alert exactly once.
    const alerts = r.segments.flatMap((s) => s.alerts);
    expect(alerts).toHaveLength(input.length);
    expect(new Set(alerts.map((a) => a.id))).toEqual(new Set(input.map((a) => a.id)));
    // Free start + free end consume two units; the rest pair into gaps.
    expect(r.gaps).toHaveLength(KEPT - 1);
    // Budgeted: fixed code runs in ~1s locally (several times that on a slow
    // CI runner); the O(V x E) scan needs minutes. See the file header.
    expect(ms).toBeLessThan(10_000);
  });

  it("fills gaps on the same input without ts within budget [perf] (control)", () => {
    const input = gappyInput(false);
    const t0 = performance.now();
    const r = expectSegments(reconstruct(input));
    const ms = performance.now() - t0;
    expect(r.gaps).toHaveLength(KEPT - 1);
    expect(ms).toBeLessThan(10_000);
  });
});
