import { describe, it, expect } from "vitest";

// Scaffold smoke test: proves vitest runs and bigint money survives a round trip.
// Issue #3+ replace this with the real module tests.
describe("scaffold", () => {
  it("runs vitest with ESM imports", () => {
    expect(true).toBe(true);
  });

  it("handles bigint money (plan rule 2)", () => {
    const kobo = 25000n * 100n;
    expect(kobo).toBe(2_500_000n);
  });
});
