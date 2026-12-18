import { describe, it, expect } from "vitest";
import { parseText } from "../src/parse.js";
import type { ParsedAlert, ParseProblem } from "../src/parse.js";

// parseText handles the plain format: one alert per line, never throws,
// returns { alerts, errors }. Errors carry line numbers and reasons.
describe("parseText - basic parsing", () => {
  it("parses a minimal line with no optional fields", () => {
    const { alerts, errors } = parseText("CR 25000.00 61240.50\n");
    expect(errors).toEqual([]);
    expect(alerts).toHaveLength(1);
    const a = alerts[0] as ParsedAlert;
    expect(a.direction).toBe("CR");
    expect(a.amount).toBe(2_500_000n);
    expect(a.balanceAfter).toBe(6_124_050n);
    expect(a.line).toBe(1);
    expect(a.ts).toBeUndefined();
    expect(a.ref).toBeUndefined();
    expect(a.acct).toBeUndefined();
  });

  it("parses a full line with key=value tokens in any order", () => {
    const line =
      "DR 1500.00 59740.50 acct=1234 ts=2026-11-03T10:15:00Z ref=REF123";
    const { alerts, errors } = parseText(line);
    expect(errors).toEqual([]);
    const a = alerts[0] as ParsedAlert;
    expect(a.direction).toBe("DR");
    expect(a.amount).toBe(150_000n);
    expect(a.balanceAfter).toBe(5_974_050n);
    expect(a.acct).toBe("1234");
    expect(a.ref).toBe("REF123");
    expect(a.ts).toBe(Date.parse("2026-11-03T10:15:00Z"));
  });

  it("ignores unknown key=value keys rather than failing", () => {
    const { alerts, errors } = parseText(
      "CR 100.00 200.00 note=hello ts=2026-01-01T00:00:00Z",
    );
    expect(errors).toEqual([]);
    expect((alerts[0] as ParsedAlert).ts).toBe(Date.parse("2026-01-01T00:00:00Z"));
  });

  it("assigns ids from input order (a1, a2, ...)", () => {
    const { alerts } = parseText(
      "CR 1.00 2.00\nDR 1.00 1.00\nCR 5.00 6.00\n",
    );
    expect(alerts.map((a) => (a as ParsedAlert).id)).toEqual([
      "a1",
      "a2",
      "a3",
    ]);
  });

  it("keeps the raw source line", () => {
    const { alerts } = parseText("CR 1.00 2.00\n");
    expect((alerts[0] as ParsedAlert).raw).toBe("CR 1.00 2.00");
  });

  it("parses currency-prefixed amounts", () => {
    const { alerts, errors } = parseText("CR NGN 25,000.00 61,240.50\n");
    expect(errors).toEqual([]);
    expect((alerts[0] as ParsedAlert).amount).toBe(2_500_000n);
    expect((alerts[0] as ParsedAlert).balanceAfter).toBe(6_124_050n);
  });

  it("rejoins a currency prefix before the balance too", () => {
    const { alerts, errors } = parseText("CR 25000.00 NGN 61,240.50\n");
    expect(errors).toEqual([]);
    expect((alerts[0] as ParsedAlert).balanceAfter).toBe(6_124_050n);
  });

  it("rejoins currency prefixes on both amount and balance", () => {
    const { alerts, errors } = parseText("DR NGN 1,500.00 N 59,740.50\n");
    expect(errors).toEqual([]);
    expect((alerts[0] as ParsedAlert).amount).toBe(150_000n);
    expect((alerts[0] as ParsedAlert).balanceAfter).toBe(5_974_050n);
  });
});

describe("parseText - whitespace and comments", () => {
  it("handles CRLF line endings", () => {
    const { alerts, errors } = parseText("CR 1.00 2.00\r\nDR 1.00 1.00\r\n");
    expect(errors).toEqual([]);
    expect(alerts).toHaveLength(2);
    expect((alerts[1] as ParsedAlert).line).toBe(2);
  });

  it("strips a UTF-8 BOM", () => {
    const { alerts, errors } = parseText("﻿CR 1.00 2.00\n");
    expect(errors).toEqual([]);
    expect(alerts).toHaveLength(1);
  });

  it("treats tabs as whitespace separators", () => {
    const { alerts, errors } = parseText("CR\t1.00\t2.00\n");
    expect(errors).toEqual([]);
    expect(alerts).toHaveLength(1);
    expect((alerts[0] as ParsedAlert).amount).toBe(100n);
  });

  it("skips blank lines and keeps line numbers true to the source", () => {
    const { alerts, errors } = parseText(
      "\nCR 1.00 2.00\n\n\nDR 1.00 1.00\n",
    );
    expect(errors).toEqual([]);
    expect(alerts).toHaveLength(2);
    expect((alerts[1] as ParsedAlert).line).toBe(5);
  });

  it("ignores # comments, including indented ones", () => {
    const { alerts, errors } = parseText(
      "# header comment\nCR 1.00 2.00\n   # indented comment\nDR 1.00 1.00\n",
    );
    expect(errors).toEqual([]);
    expect(alerts).toHaveLength(2);
    expect((alerts[1] as ParsedAlert).line).toBe(4);
  });

  it("trims whitespace-padded direction tokens", () => {
    const { alerts, errors } = parseText("  cr   1.00  2.00  \n");
    expect(errors).toEqual([]);
    expect((alerts[0] as ParsedAlert).direction).toBe("CR");
  });
});

describe("parseText - empty input", () => {
  it("returns empty results for an empty string", () => {
    const { alerts, errors } = parseText("");
    expect(alerts).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("returns empty results for whitespace-only input", () => {
    const { alerts, errors } = parseText("\n\n   \n\t\n");
    expect(alerts).toEqual([]);
    expect(errors).toEqual([]);
  });
});

describe("parseText - malformed lines", () => {
  it("reports each malformed line with its line number and keeps good lines", () => {
    const text = [
      "CR 1.00 2.00",
      "XX 1.00 2.00", // bad direction
      "CR abc 2.00", // bad amount
      "CR 1.00", // missing balance
      "DR 2.00 3.00",
    ].join("\n");
    const { alerts, errors } = parseText(text);
    expect(alerts).toHaveLength(2);
    expect((alerts[0] as ParsedAlert).line).toBe(1);
    expect((alerts[1] as ParsedAlert).line).toBe(5);
    expect(errors).toHaveLength(3);
    expect(errors.map((e) => (e as ParseProblem).line)).toEqual([2, 3, 4]);
    for (const e of errors) {
      expect((e as ParseProblem).message.length).toBeGreaterThan(0);
    }
  });

  it("reports a negative amount as a per-line error, not a throw", () => {
    const { errors } = parseText("CR -5.00 10.00\n");
    expect(errors).toHaveLength(1);
    expect((errors[0] as ParseProblem).line).toBe(1);
  });

  // Plan §9: amount = 0 is an edge case. A zero amount would be a zero-weight
  // graph edge downstream, so the line is rejected with a typed problem.
  it("rejects amount = 0 as a per-line error with its line number", () => {
    const { alerts, errors } = parseText("CR 1.00 2.00\nCR 0.00 100.00\nDR 5.00 3.00\n");
    expect(alerts).toHaveLength(2); // good lines still parse
    expect(errors).toHaveLength(1);
    expect((errors[0] as ParseProblem).line).toBe(2);
    expect((errors[0] as ParseProblem).code).toBe("ZERO");
    expect((errors[0] as ParseProblem).message).toContain("0.00");
  });

  it("rejects a currency-prefixed zero amount", () => {
    const { alerts, errors } = parseText("CR NGN 0.00 100.00\n");
    expect(alerts).toEqual([]);
    expect(errors).toHaveLength(1);
    expect((errors[0] as ParseProblem).code).toBe("ZERO");
  });

  it("reports an amount with 3 decimals as an error", () => {
    const { errors } = parseText("CR 5.005 10.00\n");
    expect(errors).toHaveLength(1);
  });

  it("reports a bad ts value as an error", () => {
    const { errors } = parseText("CR 1.00 2.00 ts=not-a-date\n");
    expect(errors).toHaveLength(1);
    expect((errors[0] as ParseProblem).line).toBe(1);
  });

  it("rejects ts with an impossible month (would be NaN)", () => {
    const { alerts, errors } = parseText("CR 1.00 2.00 ts=2026-13-01T00:00:00Z\n");
    expect(alerts).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect((errors[0] as ParseProblem).code).toBe("BAD_TS");
  });

  it("rejects ts with an impossible day (would roll over)", () => {
    const { alerts, errors } = parseText("CR 1.00 2.00 ts=2026-02-30T00:00:00Z\n");
    expect(alerts).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect((errors[0] as ParseProblem).code).toBe("BAD_TS");
  });

  it("rejects ts with an impossible hour 24 (would roll over)", () => {
    const { alerts, errors } = parseText("CR 1.00 2.00 ts=2026-01-01T24:00:00Z\n");
    expect(alerts).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect((errors[0] as ParseProblem).code).toBe("BAD_TS");
  });

  it("accepts valid ts with fractional seconds", () => {
    const { alerts, errors } = parseText("CR 1.00 2.00 ts=2026-01-01T00:00:00.123Z\n");
    expect(errors).toEqual([]);
    expect((alerts[0] as ParsedAlert).ts).toBe(Date.parse("2026-01-01T00:00:00.123Z"));
  });

  it("accepts valid ts with a +00:00 offset", () => {
    const { alerts, errors } = parseText("CR 1.00 2.00 ts=2026-11-03T10:15:00+00:00\n");
    expect(errors).toEqual([]);
    expect((alerts[0] as ParsedAlert).ts).toBe(Date.parse("2026-11-03T10:15:00+00:00"));
  });

  it("rejects a date-only value on ts (ts must be full ISO UTC)", () => {
    const { errors } = parseText("CR 1.00 2.00 ts=2026-11-03\n");
    expect(errors).toHaveLength(1);
  });

  it("reports a duplicate key=value token as an error", () => {
    const { errors } = parseText("CR 1.00 2.00 ref=A ref=B\n");
    expect(errors).toHaveLength(1);
  });

  it("reports a key=value token missing its value as an error", () => {
    const { errors } = parseText("CR 1.00 2.00 ref=\n");
    expect(errors).toHaveLength(1);
  });

  it("strips paired double quotes around a ref value", () => {
    const { alerts, errors } = parseText('CR 1.00 2.00 ref="REF 123"\n');
    expect(errors).toEqual([]);
    expect((alerts[0] as ParsedAlert).ref).toBe("REF 123");
  });

  it("strips paired double quotes around a money amount", () => {
    const { alerts, errors } = parseText('CR "25,000.00" 61,240.50\n');
    expect(errors).toEqual([]);
    expect((alerts[0] as ParsedAlert).amount).toBe(2_500_000n);
  });

  it("reports a malformed lone quote as a per-line error", () => {
    const { alerts, errors } = parseText('CR "25,000.00 61,240.50\n');
    expect(alerts).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect((errors[0] as ParseProblem).line).toBe(1);
  });

  it("reports an unterminated quoted value as a per-line error", () => {
    const { alerts, errors } = parseText('CR 1.00 2.00 ref="x\n');
    expect(alerts).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect((errors[0] as ParseProblem).line).toBe(1);
  });

  it("never throws on arbitrary garbage", () => {
    const garbage = [
      "\u0000\u0001\u0002",
      "%%%",
      "CR",
      "=",
      "ts=",
      "CR 1e5 2e5",
      "DR ₦,₦,₦ x y",
      "CR 99999999999999999999 1",
      "\\ backslash \\ ' quote \" quote",
    ].join("\n");
    const { alerts, errors } = parseText(garbage);
    expect(alerts).toEqual([]);
    expect(errors.length).toBeGreaterThan(0);
  });
});

describe("parseText - day and acct fields", () => {
  it("parses date=YYYY-MM-DD into day", () => {
    const { alerts, errors } = parseText("CR 1.00 2.00 date=2026-11-03\n");
    expect(errors).toEqual([]);
    expect((alerts[0] as ParsedAlert).day).toBe("2026-11-03");
  });

  it("parses date=MM-DD into day", () => {
    const { alerts, errors } = parseText("CR 1.00 2.00 date=03-11\n");
    expect(errors).toEqual([]);
    expect((alerts[0] as ParsedAlert).day).toBe("03-11");
  });

  it("rejects an invalid date value", () => {
    const { errors } = parseText("CR 1.00 2.00 date=13-45\n");
    expect(errors).toHaveLength(1);
  });

  it("parses acct as an opaque tag", () => {
    const { alerts, errors } = parseText("CR 1.00 2.00 acct=***1234\n");
    expect(errors).toEqual([]);
    expect((alerts[0] as ParsedAlert).acct).toBe("***1234");
  });
});

describe("parseText - line cap", () => {
  it("accepts exactly 200,000 lines when newline-terminated", () => {
    const lines: string[] = [];
    for (let i = 0; i < 200_000; i++) lines.push("CR 1.00 2.00");
    const { alerts, errors } = parseText(lines.join("\n") + "\n");
    expect(errors).toEqual([]);
    expect(alerts).toHaveLength(200_000);
  });

  it("caps at 200,000 lines with a clear error", () => {
    const lines: string[] = [];
    for (let i = 0; i < 200_001; i++) lines.push("CR 1.00 2.00");
    const { alerts, errors } = parseText(lines.join("\n"));
    expect(errors).toHaveLength(1);
    expect((errors[0] as ParseProblem).code).toBe("TOO_MANY_LINES");
    expect((errors[0] as ParseProblem).message).toContain("200,000");
    expect(alerts).toEqual([]);
  });

  it("accepts exactly 200,000 lines", () => {
    const lines: string[] = [];
    for (let i = 0; i < 200_000; i++) lines.push("CR 1.00 2.00");
    const { alerts, errors } = parseText(lines.join("\n"));
    expect(errors).toEqual([]);
    expect(alerts).toHaveLength(200_000);
  });
});
