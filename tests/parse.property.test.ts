import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { parseText } from "../src/parse.js";

// Plan section 9, property test D: fuzz the parser with arbitrary strings —
// it must never throw, only return alerts and/or errors.
// Fixed seed + limited runs keeps the suite deterministic and fast.
describe("parseText - property D (never throws)", () => {
  it("returns a result (never throws) for arbitrary text", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 2_000 }), (text) => {
        const { alerts, errors } = parseText(text);
        // Invariants that must hold for every input:
        expect(alerts.length + errors.length).toBeGreaterThanOrEqual(0);
        for (const a of alerts) {
          expect(a.amount).toBeGreaterThanOrEqual(0n);
          expect(["CR", "DR"]).toContain(a.direction);
        }
        for (const e of errors) {
          expect(typeof e.message).toBe("string");
          expect(e.message.length).toBeGreaterThan(0);
        }
      }),
      { seed: 0xC0FFEE, numRuns: 300 },
    );
  });

  it("never throws on arbitrary lines joined into one input", () => {
    const lineArb = fc.array(fc.string({ maxLength: 120 }), {
      maxLength: 50,
    });
    fc.assert(
      fc.property(lineArb, (lines) => {
        const result = parseText(lines.join("\n"));
        expect(result.errors.length + result.alerts.length).toBeGreaterThanOrEqual(0);
      }),
      { seed: 0xBEEF, numRuns: 200 },
    );
  });
});
