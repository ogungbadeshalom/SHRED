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

  // The #11 fix pops the phantom empty segment a trailing newline creates in
  // split's output; pin that the over-cap count is the real line count, not
  // the split-array length (which would be 200,002 here).
  it("rejects 200,001 newline-terminated lines, counting 200,001", () => {
    const lines: string[] = [];
    for (let i = 0; i < 200_001; i++) lines.push("CR 1.00 2.00");
    const { alerts, errors } = parseText(lines.join("\n") + "\n");
    expect(errors).toHaveLength(1);
    expect((errors[0] as ParseProblem).code).toBe("TOO_MANY_LINES");
    expect((errors[0] as ParseProblem).message).toContain("200,001");
    expect(alerts).toEqual([]);
  });
});

// test_gaps-3 on #11: the easy quoted shapes were pinned pre-#11; these are the
// harder ones. tokenize strips paired quotes anywhere in a token, so an odd
// quote leaves one literal (BAD_QUOTE), an empty pair vanishes into the token
// (EMPTY_VALUE), and quoted money reaches parseKobo quote-free. Pin all three
// interactions plus quoted balance/amount so tokeniser edits cannot drift.
describe("parseText - quoted-input hard shapes", () => {
  it("reports a quote inside a value as BAD_QUOTE", () => {
    const { alerts, errors } = parseText('CR 1.00 2.00 ref="a"b"\n');
    expect(alerts).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect((errors[0] as ParseProblem).code).toBe("BAD_QUOTE");
    expect((errors[0] as ParseProblem).line).toBe(1);
  });

  it("reports an empty quoted value as EMPTY_VALUE", () => {
    const { alerts, errors } = parseText('CR 1.00 2.00 ref=""\n');
    expect(alerts).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect((errors[0] as ParseProblem).code).toBe("EMPTY_VALUE");
    expect((errors[0] as ParseProblem).line).toBe(1);
  });

  it("parses a quoted balance", () => {
    const { alerts, errors } = parseText('CR 25,000.00 "61,240.50"\n');
    expect(errors).toEqual([]);
    expect((alerts[0] as ParsedAlert).amount).toBe(2_500_000n);
    expect((alerts[0] as ParsedAlert).balanceAfter).toBe(6_124_050n);
  });

  it("parses both money fields quoted", () => {
    const { alerts, errors } = parseText('CR "25,000.00" "61,240.50"\n');
    expect(errors).toEqual([]);
    expect((alerts[0] as ParsedAlert).amount).toBe(2_500_000n);
    expect((alerts[0] as ParsedAlert).balanceAfter).toBe(6_124_050n);
  });
});

// test_gaps-4 on #11: the malformed-grouping suite only violated the FIRST
// group after a comma. A weakened regex that let later groups slide would pass
// that suite — pin the later-group shapes judges would actually type, plus the
// NGN-prefix interaction (the comma after the prefix is stray, not grouping).
describe("parseText - later comma-group violations", () => {
  it("rejects a misgrouped later group after the NGN prefix", () => {
    const { alerts, errors } = parseText("CR NGN 12,34567 61,240.50\n");
    expect(alerts).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect((errors[0] as ParseProblem).code).toBe("STRAY_CHARS");
    expect((errors[0] as ParseProblem).line).toBe(1);
  });

  it("rejects a misgrouped third group with decimals", () => {
    const { alerts, errors } = parseText("CR NGN 1,234,5678.00 61,240.50\n");
    expect(alerts).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect((errors[0] as ParseProblem).code).toBe("STRAY_CHARS");
    expect((errors[0] as ParseProblem).line).toBe(1);
  });

  it("rejects a comma directly after the currency prefix as stray", () => {
    const { alerts, errors } = parseText("CR NGN,25,000 61240.50\n");
    expect(alerts).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect((errors[0] as ParseProblem).code).toBe("STRAY_CHARS");
    expect((errors[0] as ParseProblem).line).toBe(1);
  });
});

// Issue #37 BUG 1: problem messages echoed unbounded user tokens — a 2MB
// token produced a ~2MB message (the exact class the #16 money.ts fix
// bounded with echoForMessage). Every echo of user input in a problem
// message must be truncated to a short prefix, so the message stays well
// under 200 chars and survives shell pipes and the CLI's maxBuffer.
describe("parseText - bounded problem messages", () => {
  const huge = "z".repeat(2_000_000);
  const cases: [string, string][] = [
    ["BAD_DIRECTION", `X${huge} 1.00 2.00`],
    ["BAD_TOKEN", `CR 1.00 2.00 t${huge}`],
    ["BAD_TS", `CR 1.00 2.00 ts=${huge}`],
    ["BAD_DATE", `CR 1.00 2.00 date=${huge}`],
    ["EMPTY_VALUE", `CR 1.00 2.00 k${huge}=`], // huge unknown key, empty value
  ];
  for (const [code, line] of cases) {
    it(`truncates the echoed value in a ${code} message`, () => {
      const { errors } = parseText(line);
      expect(errors).toHaveLength(1);
      expect((errors[0] as ParseProblem).code).toBe(code);
      const message = (errors[0] as ParseProblem).message;
      expect(message.length).toBeLessThan(200); // bounded, not megabytes
      expect(message).toContain("…"); // and says it was cut
    });
  }
});

// Issue #37 BUG 2: date= only checked month 1-12 / day 1-31, so impossible
// calendar days (02-30, 04-31, 2025-02-29) were accepted while ts= rejects
// the same days via a real-calendar round-trip. The bogus day then feeds
// circuit-start ordering and day resolution downstream.
describe("parseText - date= real calendar days", () => {
  it("rejects 02-30 (February never has 30 days)", () => {
    const { alerts, errors } = parseText("CR 1.00 2.00 date=02-30\n");
    expect(alerts).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect((errors[0] as ParseProblem).code).toBe("BAD_DATE");
  });

  it("rejects 04-31 (April has 30 days)", () => {
    const { alerts, errors } = parseText("CR 1.00 2.00 date=04-31\n");
    expect(alerts).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect((errors[0] as ParseProblem).code).toBe("BAD_DATE");
  });

  it("rejects 2025-02-29 (2025 is not a leap year)", () => {
    const { alerts, errors } = parseText("CR 1.00 2.00 date=2025-02-29\n");
    expect(alerts).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect((errors[0] as ParseProblem).code).toBe("BAD_DATE");
  });

  it("still accepts the genuine leap day 2024-02-29", () => {
    const { alerts, errors } = parseText("CR 1.00 2.00 date=2024-02-29\n");
    expect(errors).toEqual([]);
    expect((alerts[0] as ParsedAlert).day).toBe("2024-02-29");
  });

  it("accepts yearless 02-29 (real in some year; no year to invalidate it)", () => {
    const { alerts, errors } = parseText("CR 1.00 2.00 date=02-29\n");
    expect(errors).toEqual([]);
    expect((alerts[0] as ParsedAlert).day).toBe("02-29");
  });
});

// test_gaps-5 on #11: canonicalTs's fraction handling (>3-digit truncation)
// and offset collapse have no direct unit — the round-trip in isValidTimestamp
// is the only guard. If canonicalTs's slice/pad ever drifted from what
// Date.parse/ISO render, valid timestamps would start being REJECTED. Pin the
// truncation, the second boundary, the -00:00 offset, and one shape that must
// stay invalid.
describe("parseText - ts canonical form and truncation", () => {
  it("truncates a >3-digit fraction to milliseconds", () => {
    const { alerts, errors } = parseText(
      "CR 1.00 2.00 ts=2026-01-01T00:00:00.123456789Z\n",
    );
    expect(errors).toEqual([]);
    expect((alerts[0] as ParsedAlert).ts).toBe(
      Date.parse("2026-01-01T00:00:00.123Z"),
    );
  });

  it("survives the round-trip at the second boundary (.9999Z)", () => {
    const { alerts, errors } = parseText(
      "CR 1.00 2.00 ts=2026-01-01T00:00:00.9999Z\n",
    );
    expect(errors).toEqual([]);
    expect((alerts[0] as ParsedAlert).ts).toBe(
      Date.parse("2026-01-01T00:00:00.999Z"),
    );
  });

  it("accepts a -00:00 offset as UTC", () => {
    const { alerts, errors } = parseText(
      "CR 1.00 2.00 ts=2026-11-03T10:15:00-00:00\n",
    );
    expect(errors).toEqual([]);
    expect((alerts[0] as ParsedAlert).ts).toBe(
      Date.parse("2026-11-03T10:15:00Z"),
    );
  });

  it("keeps a fraction without Z malformed (BAD_TS)", () => {
    const { alerts, errors } = parseText(
      "CR 1.00 2.00 ts=2026-01-01T00:00:00.1234\n",
    );
    expect(alerts).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect((errors[0] as ParseProblem).code).toBe("BAD_TS");
    expect((errors[0] as ParseProblem).line).toBe(1);
  });
});
