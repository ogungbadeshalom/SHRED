import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { normalise } from "../src/normalise.js";
import { reconstruct } from "../src/reconstruct.js";
import type { ParsedAlert } from "../src/parse.js";

// Plan section 9, property test A: a random valid history, seeded-shuffled,
// with all balances unique, must recover the exact original order.
// (#5 carries C, #6 carries B, the parser fuzz is D; A lived nowhere.)
//
// Fixed seed + bounded runs keeps this deterministic and fast (plan rule 4).
// fast-check v4 option names are {min, max} for integer/bigInt (camelCase
// minValue/maxValue is silently ignored — verified against fc 4.11.1).

// Build ParsedAlerts the way parseText would, tagging each with ref=r<true
// position>. ids can't carry identity here: normalise() reassigns a1..aN over
// the *shuffled* pile order, but ref is carried through untouched.
let lineCounter = 0;
function alertFromEdge(
  direction: "CR" | "DR",
  amountKobo: bigint,
  balanceAfterKobo: bigint,
  truePosition: number,
): ParsedAlert {
  lineCounter += 1;
  return {
    id: "a0", // normalise() re-assigns final ids; stub must not survive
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
    // keys[i] decides the swap partner; any deterministic function of it works.
    const j = Math.abs(keys[i] ?? 0) % (i + 1);
    const tmp = out[i] as T;
    out[i] = out[j] as T;
    out[j] = tmp;
  }
  return out;
}

/** Build a valid history: distinct balances, amounts > 0, no overdrafts. */
function buildHistory(
  len: number,
  step: bigint,
  keys: readonly number[],
): ParsedAlert[] {
  // Balances are base + distinct multipliers * step, so every node is unique
  // by construction; multipliers come pre-shuffled so directions vary.
  const multipliers = seededShuffle(
    Array.from({ length: len + 1 }, (_, i) => i + 1),
    keys,
  );
  const base = 100_000_000n * step; // far from 0; no NEGATIVE_BALANCE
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

/** Run the pipeline on a pile and assert the exact true order came back. */
function expectExactRecovery(
  trueOrder: readonly ParsedAlert[],
  pile: readonly ParsedAlert[],
): void {
  const { alerts: clean, problems } = normalise(pile);
  expect(problems).toEqual([]);
  const result = reconstruct(clean);

  expect(result.kind).toBe("trail"); // unique balances + complete chain
  if (result.kind !== "trail") return;
  // Exact original order, alert for alert (refs carry the true position).
  expect(result.timeline.map((a) => a.ref)).toEqual(trueOrder.map((a) => a.ref));
  // Every alert used exactly once, and the chain actually chains.
  expect(new Set(result.timeline.map((a) => a.ref)).size).toBe(trueOrder.length);
  for (let i = 0; i + 1 < trueOrder.length; i++) {
    expect(result.timeline[i]!.balanceAfter).toBe(result.timeline[i + 1]!.balanceBefore);
  }
  // Open trail (len >= 1 always yields a +1 and a -1 node): no START_UNKNOWN.
  expect(result.flags).toEqual([]);
}

describe("reconstruct - property A (random valid history, exact order recovered)", () => {
  it("recovers the exact original order for every generated history", () => {
    const lenArb = fc.integer({ min: 1, max: 40 });
    const stepArb = fc.bigInt({ min: 1n, max: 10_000_000n }); // kobo per step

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
          // The pile Shred receives: same alerts, seeded-shuffled order.
          const shuffled = seededShuffle(trueOrder, keys);
          expectExactRecovery(trueOrder, shuffled);
        },
      ),
      { seed: 0xa11ce, numRuns: 150 },
    );
  });

  it("recovers the order even when the shuffle is the identity (already sorted pile)", () => {
    // Pins that reconstruction preserves input order when the pile happens to
    // be the true order already.
    const len = 6;
    const step = 500n;
    const trueOrder = buildHistory(len, step, Array.from({ length: 41 }, () => 0));
    expectExactRecovery(trueOrder, trueOrder);
  });
});
