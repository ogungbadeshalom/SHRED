import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { normalise } from "../src/normalise.js";
import { reconstruct } from "../src/reconstruct.js";
import type { SegmentsResult } from "../src/reconstruct.js";
import type { ParsedAlert } from "../src/parse.js";
import type { NormalisedAlert } from "../src/normalise.js";

// Plan section 9, property test B (issue #6): delete k random MIDDLE alerts
// from a valid history, shuffle, and check two invariants for every case:
//   1. Shred returns only alerts that were in the input (never invents).
//   2. Conservation: the sum of returned signed amounts plus the signed net
//      of all gaps equals last balance minus first balance of what was
//      returned — the money story closes end to end.
// Also: items chain structurally (each segment starts at the balance its
// preceding gap ended at), and first/last deletions yield a clean trail.
// Fixed seed + bounded runs keeps this deterministic and fast (plan rule 4).

let lineCounter = 0;
function alertFromEdge(
  direction: "CR" | "DR",
  amountKobo: bigint,
  balanceAfterKobo: bigint,
  truePosition: number,
): ParsedAlert {
  lineCounter += 1;
  return {
    id: "a0",
    line: lineCounter,
    direction,
    amount: amountKobo,
    balanceAfter: balanceAfterKobo,
    ref: `r${truePosition}`,
    raw: "",
  };
}

/** Deterministic Fisher-Yates over a copy, driven by a fast-check integer array. */
function seededShuffle<T>(items: readonly T[], keys: readonly number[]): T[] {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.abs(keys[i] ?? 0) % (i + 1);
    const tmp = out[i] as T;
    out[i] = out[j] as T;
    out[j] = tmp;
  }
  return out;
}

/** Valid history with distinct balances (same builder as property A). */
function buildHistory(
  len: number,
  step: bigint,
  keys: readonly number[],
): ParsedAlert[] {
  const multipliers = seededShuffle(
    Array.from({ length: len + 1 }, (_, i) => i + 1),
    keys,
  );
  const base = 100_000_000n * step;
  const balances: bigint[] = multipliers.map((m) => base + BigInt(m) * step);

  const trueOrder: ParsedAlert[] = [];
  for (let i = 0; i < len; i++) {
    const before = balances[i] as bigint;
    const after = balances[i + 1] as bigint;
    if (after > before) {
      trueOrder.push(alertFromEdge("CR", after - before, after, i));
    } else {
      trueOrder.push(alertFromEdge("DR", before - after, after, i));
    }
  }
  return trueOrder;
}

/** Delete k interior positions (never 0 or len-1) deterministically. */
function deleteMiddle(len: number, k: number, keys: readonly number[]): Set<number> {
  const interior: number[] = [];
  for (let i = 1; i < len - 1; i++) interior.push(i);
  const victims = new Set<number>();
  for (let i = 0; i < k && interior.length > 0; i++) {
    // Deterministic pick from the remaining interior positions.
    const idx = Math.abs(keys[(i * 7 + 3) % keys.length] ?? 0) % interior.length;
    const pos = interior.splice(idx, 1)[0] as number;
    victims.add(pos);
  }
  return victims;
}

/** Both structural invariants, shared by the property and the named cases. */
function checkInvariants(
  result: ReturnType<typeof reconstruct>,
  inputAlerts: readonly NormalisedAlert[],
): void {
  // Never invents: every alert Shred returns came from the input, once each.
  const returned = result.kind === "trail"
    ? result.timeline
    : result.kind === "segments"
      ? result.segments.flatMap((s) => s.alerts)
      : [];
  expect(new Set(returned.map((a) => a.ref))).toEqual(new Set(inputAlerts.map((a) => a.ref)));
  expect(returned).toHaveLength(inputAlerts.length);

  if (result.kind === "trail") {
    // Conservation for a clean trail: sum of signed = last - first balance.
    const signed = returned.reduce(
      (acc, a) => acc + (a.direction === "CR" ? a.amount : -a.amount),
      0n,
    );
    if (returned.length > 0) {
      expect(signed).toBe(
        returned[returned.length - 1]!.balanceAfter - returned[0]!.balanceBefore,
      );
    }
    return;
  }
  if (result.kind !== "segments") return;

  // Conservation with gaps: signed amounts + signed gap nets = walk end -
  // walk start. The walk STARTS at the first item's balance — which is the
  // first real alert's balanceBefore, or the first gap's `from` when the
  // trail opens with a gap (empty leading segment: a deficit node with no
  // outgoing real alert bounces the walk straight into the next dummy).
  const signed = returned.reduce(
    (acc, a) => acc + (a.direction === "CR" ? a.amount : -a.amount),
    0n,
  );
  const gapNet = result.gaps.reduce((acc, g) => acc + g.net, 0n);
  const firstSeg = result.segments[0]!.alerts;
  const lastSeg = result.segments[result.segments.length - 1]!.alerts;
  const walkStart =
    firstSeg.length > 0 ? firstSeg[0]!.balanceBefore : result.gaps[0]!.from;
  const walkEnd =
    lastSeg.length > 0
      ? lastSeg[lastSeg.length - 1]!.balanceAfter
      : result.gaps[result.gaps.length - 1]!.to;
  expect(signed + gapNet).toBe(walkEnd - walkStart);

  // Structural chaining: each gap starts where the previous item ended, and
  // each segment starts where the previous gap ended. Empty segments (two
  // consecutive gaps) chain gap.to -> next gap.from.
  const segs = result.segments;
  for (let i = 0; i < result.gaps.length; i++) {
    const gap = result.gaps[i] as { from: bigint; to: bigint };
    const before = segs[i]!.alerts;
    const after = segs[i + 1]!.alerts;
    if (before.length > 0) {
      expect(before[before.length - 1]!.balanceAfter).toBe(gap.from);
    } else if (i > 0) {
      // Empty segment between two gaps: the walk hopped straight through.
      expect(gap.from).toBe((result.gaps[i - 1] as { to: bigint }).to);
    }
    if (after.length > 0) {
      expect(after[0]!.balanceBefore).toBe(gap.to);
    }
  }
}

/** Non-empty segments flattened, for the conservation endpoints. */
function flattenSegments(r: SegmentsResult): NormalisedAlert[] {
  const nonEmpty = r.segments.filter((s) => s.alerts.length > 0);
  // Conservation endpoints use the actual first/last real alerts.
  const flat: NormalisedAlert[] = [];
  for (const s of nonEmpty) flat.push(...s.alerts);
  return flat;
}

describe("reconstruct - property B (deleted middle alerts, gaps conserve money)", () => {
  it("returns only input alerts and closes the money story for every case", () => {
    const lenArb = fc.integer({ min: 3, max: 30 }); // need interior positions
    const kArb = fc.integer({ min: 1, max: 4 });
    const stepArb = fc.bigInt({ min: 1n, max: 10_000_000n });

    fc.assert(
      fc.property(
        lenArb,
        kArb,
        stepArb,
        fc.array(fc.integer({ min: 0, max: 2 ** 31 - 1 }), {
          minLength: 61,
          maxLength: 61,
        }),
        (len, k, step, keys) => {
          const trueOrder = buildHistory(len, step, keys);
          const victims = deleteMiddle(len, k, keys);
          if (victims.size === 0) return; // k > interior count: skip
          const survivors = trueOrder.filter((_, i) => !victims.has(i));
          const pile = seededShuffle(survivors, keys);
          const { alerts: clean, problems } = normalise(pile);
          expect(problems).toEqual([]);
          const result = reconstruct(clean);
          // Only input alerts, structural chaining, conservation.
          checkInvariants(result, clean);
        },
      ),
      { seed: 0xb0b, numRuns: 150 },
    );
  });

  it("first alert deleted: a valid shorter trail, no crash, same invariants", () => {
    const lenArb = fc.integer({ min: 2, max: 25 });
    const stepArb = fc.bigInt({ min: 1n, max: 10_000_000n });
    fc.assert(
      fc.property(
        lenArb,
        stepArb,
        fc.array(fc.integer({ min: 0, max: 2 ** 31 - 1 }), {
          minLength: 41,
          maxLength: 41,
        }),
        (len, step, keys) => {
          const trueOrder = buildHistory(len, step, keys);
          const survivors = trueOrder.slice(1); // drop the FIRST alert
          const pile = seededShuffle(survivors, keys);
          const { alerts: clean } = normalise(pile);
          const result = reconstruct(clean);
          // Removing the first alert leaves a complete open trail: no gaps
          // can be proven (plan section 7: undetectable), so a trail result.
          expect(result.kind).toBe("trail");
          checkInvariants(result, clean);
        },
      ),
      { seed: 0xb1, numRuns: 60 },
    );
  });

  it("last alert deleted: a valid shorter trail, no crash, same invariants", () => {
    const lenArb = fc.integer({ min: 2, max: 25 });
    const stepArb = fc.bigInt({ min: 1n, max: 10_000_000n });
    fc.assert(
      fc.property(
        lenArb,
        stepArb,
        fc.array(fc.integer({ min: 0, max: 2 ** 31 - 1 }), {
          minLength: 41,
          maxLength: 41,
        }),
        (len, step, keys) => {
          const trueOrder = buildHistory(len, step, keys);
          const survivors = trueOrder.slice(0, -1); // drop the LAST alert
          const pile = seededShuffle(survivors, keys);
          const { alerts: clean } = normalise(pile);
          const result = reconstruct(clean);
          expect(result.kind).toBe("trail");
          checkInvariants(result, clean);
        },
      ),
      { seed: 0xb2, numRuns: 60 },
    );
  });
});
