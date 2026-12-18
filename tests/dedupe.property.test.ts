import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { dedupe } from "../src/dedupe.js";
import type { NormalisedAlert } from "../src/normalise.js";

// Plan section 9, property test C: adding random exact duplicates (with ref)
// flags all of them and leaves the cleaned history unchanged.
// Fixed seed + bounded runs keep the suite deterministic and fast (plan rule 4).

/** A unique ref: "R<line>" can never collide, so every alert is its own event. */
function toNormalised(
  line: number,
  direction: "CR" | "DR",
  amount: bigint,
  balanceAfter: bigint,
): NormalisedAlert {
  return {
    id: `a${line}`,
    line,
    direction,
    amount,
    balanceAfter,
    balanceBefore: direction === "CR" ? balanceAfter - amount : balanceAfter + amount,
    ref: `R${line}`, // unique ref: no two distinct alerts ever merge
    raw: "",
  };
}

describe("dedupe - property C (exact duplicates with ref)", () => {
  it("removes every injected copy, keeps the original sequence, and points each removal at a kept alert", () => {
    const chainArb = fc
      .array(
        fc.record({
          cr: fc.boolean(),
          amount: fc.bigInt({ min: 1n, max: 10n ** 9n }),
          balanceAfter: fc.bigInt({ min: 0n, max: 10n ** 12n }),
        }),
        { maxLength: 40 },
      )
      .map((parts) =>
        parts.map((p, i) =>
          toNormalised(
            i + 1,
            p.cr ? "CR" : "DR",
            p.amount,
            p.balanceAfter,
          ),
        ),
      );

    // Duplication pattern: for each index, how many extra copies to inject
    // after it (0, 1 or 2) and the lines those copies claim.
    const dupPatternArb = fc.array(fc.nat(2), { maxLength: 40 });

    fc.assert(
      fc.property(chainArb, dupPatternArb, (chain, dupCounts) => {
        // Build the pile: originals with injected copies after them, each
        // copy a field-for-field clone carrying its own (later) line number.
        const pile: NormalisedAlert[] = [];
        const expectedRemoved: number[] = []; // copies' lines, in pile order
        let nextLine = chain.length;
        chain.forEach((a, i) => {
          pile.push(a);
          const copies = dupCounts[i] ?? 0;
          for (let c = 0; c < copies; c++) {
            nextLine += 1;
            pile.push({ ...a, id: `a${nextLine}`, line: nextLine });
            expectedRemoved.push(nextLine);
          }
        });
        // Copies share the original's ref — that's what makes them EXACT.

        const { kept, removed, possible } = dedupe(pile);

        // 1. The cleaned history is exactly the original alerts, in order.
        expect(kept).toEqual(chain);
        // 2. Every copy was flagged, no originals were.
        expect(removed.map((r) => r.line)).toEqual(expectedRemoved);
        // 3. Each removal points at a kept alert's id, never a dropped one.
        const keptIds = new Set(kept.map((k) => k.id));
        for (const r of removed) {
          expect(keptIds.has(r.duplicateOf)).toBe(true);
        }
        // 4. Copies carry the original's unique ref, so nothing is
        //    indistinguishable: no possible-duplicate groups ever appear.
        expect(possible).toEqual([]);
      }),
      { seed: 0xD007, numRuns: 300 },
    );
  });
});
