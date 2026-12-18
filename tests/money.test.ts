import { describe, it, expect } from "vitest";
import { parseKobo, formatNaira, MoneyParseError } from "../src/money.js";

// Money is bigint kobo, never floating point (plan rule 2).
// Every rejection is a typed MoneyParseError with a reason code and,
// when the caller supplies one, the source line number.
describe("parseKobo - valid amounts", () => {
  it("parses whole naira with 0 decimals", () => {
    expect(parseKobo("25000")).toBe(2_500_000n);
  });

  it("parses 1 decimal place", () => {
    expect(parseKobo("25000.5")).toBe(2_500_050n);
  });

  it("parses 2 decimal places", () => {
    expect(parseKobo("25000.55")).toBe(2_500_055n);
  });

  it("parses thousands commas", () => {
    expect(parseKobo("25,000.00")).toBe(2_500_000n);
    expect(parseKobo("61,240.50")).toBe(6_124_050n);
  });

  it("parses the NGN prefix", () => {
    expect(parseKobo("NGN 25,000.00")).toBe(2_500_000n);
    expect(parseKobo("NGN25,000.00")).toBe(2_500_000n);
  });

  it("parses the N prefix", () => {
    expect(parseKobo("N 1500.00")).toBe(150_000n);
  });

  it("parses the naira sign prefix", () => {
    expect(parseKobo("₦61,240.50")).toBe(6_124_050n);
  });

  it("parses correctly grouped thousands commas", () => {
    expect(parseKobo("1,234,567.89")).toBe(1_234_567_89n);
    expect(parseKobo("123,456")).toBe(123_456n * 100n);
    expect(parseKobo("12,345")).toBe(12_345n * 100n);
    expect(parseKobo("1,234")).toBe(1_234n * 100n);
    expect(parseKobo("999")).toBe(999n * 100n);
  });

  it("is case-insensitive on the currency prefix", () => {
    expect(parseKobo("ngn 25000")).toBe(2_500_000n);
  });

  it("trims surrounding whitespace", () => {
    expect(parseKobo("  25000  ")).toBe(2_500_000n);
  });

  it("accepts a JS number with at most 2 decimals", () => {
    expect(parseKobo(25000.5)).toBe(2_500_050n);
    expect(parseKobo(25000)).toBe(2_500_000n);
  });

  it("accepts exactly 10^15 kobo (the cap, inclusive)", () => {
    expect(parseKobo("10000000000000.00")).toBe(10n ** 15n);
  });
});

describe("parseKobo - rejections", () => {
  // Helper: run and assert a typed error with the expected reason code.
  function expectReject(input: string | number, code: string) {
    let err: unknown;
    try {
      parseKobo(input);
      err = null;
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MoneyParseError);
    expect((err as MoneyParseError).code).toBe(code);
  }

  it("rejects empty string", () => {
    expectReject("", "EMPTY");
  });

  it("rejects whitespace-only string", () => {
    expectReject("   ", "EMPTY");
  });

  it("rejects negatives", () => {
    expectReject("-500", "NEGATIVE");
  });

  // Plan §3: amount is kobo > 0; §9 names amount = 0 as an edge case. A zero
  // amount would create a zero-weight graph edge in reconstruct.ts with no
  // defined meaning, so the parse layer rejects it outright. (Balances of
  // 0.00 stay valid — formatNaira(0n) still formats, see formatNaira tests.)
  it("rejects amount = 0", () => {
    expectReject("0", "ZERO");
    expectReject("0.00", "ZERO");
    expectReject("0.0", "ZERO");
    expectReject("NGN 0.00", "ZERO");
    expectReject("₦0", "ZERO");
  });

  it("rejects 3+ decimals", () => {
    expectReject("250.005", "TOO_MANY_DECIMALS");
    expectReject("250.0055", "TOO_MANY_DECIMALS");
  });

  it("rejects the string NaN", () => {
    expectReject("NaN", "NAN");
  });

  it("rejects a JS NaN", () => {
    expectReject(Number.NaN, "NAN");
  });

  it("rejects exponent notation", () => {
    expectReject("1e5", "EXP_NOTATION");
    expectReject("1E5", "EXP_NOTATION");
  });

  it("rejects more than 10^15 kobo", () => {
    expectReject("10000000000000.01", "TOO_LARGE");
    expectReject("99999999999999999", "TOO_LARGE");
  });

  it("rejects stray characters", () => {
    expectReject("25x00", "STRAY_CHARS");
    expectReject("25000.", "STRAY_CHARS");
    expectReject(".50", "STRAY_CHARS");
  });

  it("rejects malformed comma grouping", () => {
    // The old regex [0-9]+(?:,[0-9]+)* accepted these with silently wrong
    // values: "2,5.0" parsed as 2500 kobo instead of an error.
    expectReject("2,5.0", "STRAY_CHARS");
    expectReject("12,34", "STRAY_CHARS");
    expectReject("1,2,3", "STRAY_CHARS");
    expectReject("12,345,67", "STRAY_CHARS");
    expectReject("1,23", "STRAY_CHARS");
    // Later-group violations (the shape judges would type): a weakened regex
    // that validated only the first group would pass without these pinned.
    expectReject("12,34567", "STRAY_CHARS");
    expectReject("1,234,5678.00", "STRAY_CHARS");
    // A comma directly after a currency prefix is stray, not grouping.
    expectReject("NGN,25,000", "STRAY_CHARS");
  });

  it("carries the caller's line number on the error", () => {
    let err: unknown;
    try {
      parseKobo("bad", 7);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MoneyParseError);
    expect((err as MoneyParseError).line).toBe(7);
    expect((err as MoneyParseError).message.length).toBeGreaterThan(0);
  });

  it("truncates the echoed value in every error message", () => {
    // A judge feeding a huge token (or a whole 2MB line) must get a bounded
    // error, not a 2MB message that overflows the CLI's maxBuffer.
    const huge = "9".repeat(2_000_000);
    const cases: (() => unknown)[] = [
      () => parseKobo(huge), // TOO_LARGE
      () => parseKobo(`${huge}x`), // STRAY_CHARS
      () => parseKobo(`1.${huge}`), // TOO_MANY_DECIMALS
      () => parseKobo(`-${huge}`), // NEGATIVE
      () => parseKobo(`1e${huge}`), // EXP_NOTATION
    ];
    for (const c of cases) {
      let err: unknown;
      try {
        c();
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(MoneyParseError);
      const message = (err as MoneyParseError).message;
      expect(message.length).toBeLessThan(200); // bounded, not megabytes
      expect(message).toContain("…"); // and says it was cut
    }
    // Short values still echo in full (no ellipsis for nothing).
    try {
      parseKobo("25x00");
    } catch (e) {
      expect((e as MoneyParseError).message).not.toContain("…");
    }
  });
});

describe("formatNaira", () => {
  it("formats zero", () => {
    expect(formatNaira(0n)).toBe("0.00");
  });

  it("formats kobo-only amounts", () => {
    expect(formatNaira(5n)).toBe("0.05");
    expect(formatNaira(50n)).toBe("0.50");
  });

  it("formats whole naira", () => {
    expect(formatNaira(100n)).toBe("1.00");
  });

  it("formats thousands separators", () => {
    expect(formatNaira(2_500_000n)).toBe("25,000.00");
    expect(formatNaira(6_124_050n)).toBe("61,240.50");
    expect(formatNaira(123_456_789n)).toBe("1,234,567.89");
  });

  it("formats large values", () => {
    expect(formatNaira(10n ** 15n)).toBe("10,000,000,000,000.00");
  });

  it("formats negative values with a sign", () => {
    expect(formatNaira(-150n)).toBe("-1.50");
    expect(formatNaira(-2_500_000n)).toBe("-25,000.00");
  });
});
