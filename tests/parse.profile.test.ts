// tests for parseText(text, profile) — profile-format parsing (plan 4B).
import { describe, it, expect } from "vitest";
import { loadProfile } from "../src/profile.js";
import { parseText, resolveDayYears } from "../src/parse.js";
import type { Profile } from "../src/profile.js";

// Simple profile: direction word, bare amounts, optional ref.
const SIMPLE_PATTERN =
  "^(?<direction>Credit|Debit)\\s+(?<amount>[0-9,.]+)\\s+bal\\s+(?<balance>[0-9,.]+)$";
// ExampleBank-shaped profile matching the issue's example line (DD/MM order,
// optional acct/ref, NGN prefix inside the money captures for parseKobo).
const BANK_PATTERN =
  "^ExampleBank:\\s+(?<direction>Credit|Debit)\\s+(?<amount>(?:NGN|N|₦)?\\s*[0-9][0-9,.]*)\\s+(?:to\\s+acct\\s+(?<acct>\\*{3}\\d{4})\\s+)?(?:on\\s+(?<day>\\d{2})/(?<month>\\d{2})\\s+)?(?:by\\s+(?<ref>\\w+)\\.\\s+)?Bal\\s+(?<balance>(?:NGN|N|₦)?\\s*[0-9][0-9,.]*)\\.$";

function profileWith(pattern: string, extra: Record<string, unknown> = {}): Profile {
  const res = loadProfile(JSON.stringify({ pattern, ...extra }));
  if (!res.ok) throw new Error(`test profile failed to load: ${res.message}`);
  return res.profile;
}

function parseWith(text: string, profile: Profile) {
  return parseText(text, profile);
}

describe("parseText with profile - direction mapping", () => {
  const p = profileWith(SIMPLE_PATTERN, { flags: "i" });

  it("maps Credit -> CR via default directionWords", () => {
    const { alerts, errors } = parseWith("Credit 25,000.00 bal 61,240.50", p);
    expect(errors).toEqual([]);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.direction).toBe("CR");
  });

  it("maps Debit -> DR case-insensitively (debit works too)", () => {
    const { alerts, errors } = parseWith("Debit 1,500.00 bal 59,740.50", p);
    expect(errors).toEqual([]);
    expect(alerts[0]!.direction).toBe("DR");
    const lower = parseWith("debit 100 bal 200", p);
    expect(lower.errors).toEqual([]);
    expect(lower.alerts[0]!.direction).toBe("DR");
  });

  it("custom directionWords map their own words", () => {
    const p2 = profileWith(
      "^(?<direction>IN|OUT)\\s+(?<amount>[0-9,.]+)\\s+bal\\s+(?<balance>[0-9,.]+)$",
      { directionWords: { in: "CR", out: "DR" } },
    );
    const { alerts, errors } = parseWith("IN 100 bal 200", p2);
    expect(errors).toEqual([]);
    expect(alerts[0]!.direction).toBe("CR");
    const out = parseWith("OUT 100 bal 200", p2);
    expect(out.alerts[0]!.direction).toBe("DR");
  });

  it("an unknown direction word is a per-line error; good lines still parse", () => {
    // Direction group matches ANY word, so the failure happens at the
    // directionWords lookup, not at regex-match time.
    const permissive = profileWith(
      "^(?<direction>[A-Za-z]+)\\s+(?<amount>[0-9,.]+)\\s+bal\\s+(?<balance>[0-9,.]+)$",
    );
    const { alerts, errors } = parseWith("Refund 100 bal 200\nCredit 500 bal 700", permissive);
    expect(alerts).toHaveLength(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ line: 1, code: "PROFILE_BAD_DIRECTION" });
  });
});

describe("parseText with profile - money via parseKobo", () => {
  const p = profileWith(
    "^(?<direction>Credit|Debit)\\s+(?<amount>.+?)\\s+bal\\s+(?<balance>.+?)(?:\\s+ref\\s+(?<ref>\\S+))?$",
    { flags: "i" },
  );

  it("amounts with commas and 2 decimals parse to kobo", () => {
    const { alerts, errors } = parseWith("Credit 25,000.00 bal 61,240.50", p);
    expect(errors).toEqual([]);
    expect(alerts[0]!.amount).toBe(2_500_000n);
    expect(alerts[0]!.balanceAfter).toBe(6_124_050n);
  });

  it("₦ and NGN prefixes carry over from parseKobo", () => {
    const { alerts, errors } = parseWith("Credit ₦1,000 bal 2,000", p);
    expect(errors).toEqual([]);
    expect(alerts[0]!.amount).toBe(100_000n);
    const ngn = parseWith("Credit NGN 1,000.50 bal NGN 2,000.25", p);
    expect(ngn.errors).toEqual([]);
    expect(ngn.alerts[0]!.amount).toBe(100_050n);
    expect(ngn.alerts[0]!.balanceAfter).toBe(200_025n);
  });

  it("zero balance is legitimate (parity with plain), zero amount is not", () => {
    const drained = parseWith("Credit 1,000 bal 0.00", p);
    expect(drained.errors).toEqual([]);
    expect(drained.alerts[0]!.balanceAfter).toBe(0n);
    const zeroAmount = parseWith("Credit 0.00 bal 100", p);
    expect(zeroAmount.alerts).toHaveLength(0);
    expect(zeroAmount.errors[0]).toMatchObject({ line: 1, code: "ZERO" });
  });

  it("typed money rejections become per-line problems with line numbers", () => {
    const cases: Array<[string, string]> = [
      ["Credit 1.999 bal 100", "TOO_MANY_DECIMALS"],
      ["Credit -5 bal 100", "NEGATIVE"],
      ["Credit 1e5 bal 100", "EXP_NOTATION"],
      ["Credit NaN bal 100", "NAN"],
    ];
    for (const [line, code] of cases) {
      const { alerts, errors } = parseWith(`${line}\nCredit 10 bal 20`, p);
      expect(alerts).toHaveLength(1); // good line still parsed
      expect(errors.some((e) => e.line === 1 && e.code === code)).toBe(true);
    }
  });
});

describe("parseText with profile - optional fields", () => {
  const p = profileWith(BANK_PATTERN);

  it("full ExampleBank line: all optional groups captured", () => {
    const { alerts, errors } = parseWith(
      "ExampleBank: Credit NGN 25,000.00 to acct ***1234 on 03/11 by transfer. Bal NGN 61,240.50.",
      p,
    );
    expect(errors).toEqual([]);
    expect(alerts[0]!.direction).toBe("CR");
    expect(alerts[0]!.amount).toBe(2_500_000n);
    expect(alerts[0]!.balanceAfter).toBe(6_124_050n);
    expect(alerts[0]!.acct).toBe("***1234");
    expect(alerts[0]!.day).toBe("11-03"); // month 11, day 03: DD/MM order per profile
    expect(alerts[0]!.ref).toBe("transfer");
  });

  it("optional fields absent: alert parses without them", () => {
    const { alerts, errors } = parseWith("ExampleBank: Debit NGN 1,500.00 Bal NGN 59,740.50.", p);
    expect(errors).toEqual([]);
    expect(alerts[0]!.direction).toBe("DR");
    expect(alerts[0]!.acct).toBeUndefined();
    expect(alerts[0]!.day).toBeUndefined();
    expect(alerts[0]!.ref).toBeUndefined();
  });

  it("a non-matching line is a per-line problem; good lines still parse", () => {
    const { alerts, errors } = parseWith(
      "hello world\nExampleBank: Debit NGN 1,500.00 Bal NGN 59,740.50.",
      p,
    );
    expect(alerts).toHaveLength(1);
    expect(errors).toEqual([{ line: 1, code: "PROFILE_NO_MATCH", message: expect.any(String) }]);
  });

  it("half a date (day without month) is a per-line problem", () => {
    const half = profileWith(
      "^ExampleBank:\\s+(?<direction>Credit|Debit)\\s+(?<amount>[0-9,.]+)\\s+(?:on\\s+(?<day>\\d{2})/?)?\\s*Bal\\s+(?<balance>[0-9,.]+)\\.$",
    );
    const { alerts, errors } = parseWith("ExampleBank: Credit 100.00 on 03 Bal 200.00.", half);
    expect(alerts).toHaveLength(0);
    expect(errors.some((e) => e.code === "PROFILE_BAD_DATE" && e.line === 1)).toBe(true);
  });

  it("out-of-range month or day is a per-line problem", () => {
    const badMonth = parseWith("ExampleBank: Credit 100.00 on 03/13 Bal 200.00.", p);
    expect(badMonth.alerts).toHaveLength(0);
    expect(badMonth.errors[0]).toMatchObject({ line: 1, code: "PROFILE_BAD_DATE" });
    const badDay = parseWith("ExampleBank: Credit 100.00 on 32/11 Bal 200.00.", p);
    expect(badDay.alerts).toHaveLength(0);
    expect(badDay.errors[0]).toMatchObject({ line: 1, code: "PROFILE_BAD_DATE" });
  });

  // Issue #37 BUG 2, profile form: 31/04 (DD/MM) is in 1-31 range but April
  // has 30 days; the composed MM-DD key feeds the same ordering downstream.
  it("impossible calendar days are rejected (profile form)", () => {
    const feb30 = parseWith("ExampleBank: Credit 100.00 on 30/02 Bal 200.00.", p);
    expect(feb30.alerts).toHaveLength(0);
    expect(feb30.errors[0]).toMatchObject({ line: 1, code: "PROFILE_BAD_DATE" });
    const apr31 = parseWith("ExampleBank: Credit 100.00 on 31/04 Bal 200.00.", p);
    expect(apr31.alerts).toHaveLength(0);
    expect(apr31.errors[0]).toMatchObject({ line: 1, code: "PROFILE_BAD_DATE" });
  });
});

// Issue #37 BUG 1, profile form: the profile path echoes user captures too
// (profileMoney, PROFILE_BAD_DIRECTION, PROFILE_BAD_DATE); every echo must
// use the same bounded policy as the plain format and money.ts. Each case
// uses a loose capture group so the 2MB token is actually captured (a tight
// group would PROFILE_NO_MATCH instead) and then echoed in the problem.
describe("parseText with profile - bounded problem messages", () => {
  const huge = "z".repeat(2_000_000);
  const anyDirection = profileWith(
    "^(?<direction>[A-Za-z]+)\\s+(?<amount>[0-9,.]+)\\s+bal\\s+(?<balance>[0-9,.]+)$",
  );
  const looseMoney = profileWith(
    "^(?<direction>Credit|Debit)\\s+(?<amount>.+?)\\s+bal\\s+(?<balance>[0-9,.]+)$",
  );
  const looseDay = profileWith(
    "^(?<direction>Credit|Debit)\\s+(?<amount>[0-9,.]+)\\s+bal\\s+(?<balance>[0-9,.]+)\\s+on\\s+(?<day>.+?)(?:\\s+d\\s+(?<month>.+?))?$",
  );
  const cases: Array<[string, () => { errors: { message: string }[] }]> = [
    [
      "PROFILE_BAD_DIRECTION",
      () => parseWith(`Z${huge} 100 bal 200`, anyDirection),
    ],
    [
      "money capture (profileMoney)",
      () => parseWith(`Credit ${huge} bal 200`, looseMoney),
    ],
    [
      "PROFILE_BAD_DATE half date",
      () => parseWith(`Credit 100.00 bal 200.00 on ${huge}`, looseDay),
    ],
    [
      "PROFILE_BAD_DATE range",
      () => parseWith(`Credit 100.00 bal 200.00 on ${huge} d 05`, looseDay),
    ],
  ];
  for (const [name, run] of cases) {
    it(`truncates the echoed capture in a ${name} message`, () => {
      const { errors } = run();
      expect(errors.length).toBeGreaterThan(0);
      for (const e of errors) {
        expect(e.message.length).toBeLessThan(300);
        expect(e.message).toContain("…");
      }
    });
  }
});

describe("parseText with profile - input shape parity with plain", () => {
  const p = profileWith(SIMPLE_PATTERN, { flags: "i" });

  it("BOM, CRLF, blank lines and # comments are handled like plain format", () => {
    const text = "﻿Credit 100 bal 200\r\n\r\n# a comment\r\nDebit 50 bal 150\r\n";
    const { alerts, errors } = parseWith(text, p);
    expect(errors).toEqual([]);
    expect(alerts).toHaveLength(2);
    expect(alerts[0]!.line).toBe(1);
    expect(alerts[1]!.line).toBe(4);
  });

  it("ids are assigned a1..aN over parsed alerts", () => {
    const { alerts } = parseWith("Credit 100 bal 200\nDebit 50 bal 150", p);
    expect(alerts.map((a) => a.id)).toEqual(["a1", "a2"]);
  });
});

describe("resolveDayYears", () => {
  it("resolves coarse MM-DD keys to YYYY-MM-DD with the given year", () => {
    const alerts = [
      { day: "11-03" },
      { day: "12-31" },
    ] as const;
    const resolved = resolveDayYears(alerts as never, 2026);
    expect(resolved[0]!.day).toBe("2026-11-03");
    expect(resolved[1]!.day).toBe("2026-12-31");
  });

  it("leaves full YYYY-MM-DD keys untouched", () => {
    const alerts = [{ day: "2026-01-15" }] as const;
    const resolved = resolveDayYears(alerts as never, 2025);
    expect(resolved[0]!.day).toBe("2026-01-15");
  });

  it("returns alerts without day keys unchanged and does not mutate input", () => {
    const alerts = [{ amount: 1n }, { day: "03-11" }] as const;
    const resolved = resolveDayYears(alerts as never, 2026);
    expect(resolved[1]!.day).toBe("2026-03-11");
    expect((alerts[1] as { day?: string }).day).toBe("03-11"); // input untouched
  });
});
