// tests for src/profile.ts — loading and validating a JSON regex profile.
import { describe, it, expect } from "vitest";
import { loadProfile } from "../src/profile.js";

const VALID = JSON.stringify({
  name: "TestBank",
  pattern:
    "^(?<direction>Credit|Debit)\\s+(?<amount>[0-9,.]+)\\s+bal\\s+(?<balance>[0-9,.]+)\\.$",
  flags: "i",
  directionWords: { credit: "CR", debit: "DR" },
});

describe("loadProfile - valid profiles", () => {
  it("accepts a valid profile with all optional fields", () => {
    const res = loadProfile(VALID);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.profile.name).toBe("TestBank");
    expect(res.profile.flags).toBe("i");
    expect(res.profile.directionWords.credit).toBe("CR");
    expect(res.profile.directionWords.debit).toBe("DR");
  });

  it("accepts a profile with only a pattern and defaults the rest", () => {
    const res = loadProfile(
      JSON.stringify({
        pattern:
          "^(?<direction>Credit|Debit)\\s+(?<amount>[0-9,.]+)\\s+bal\\s+(?<balance>[0-9,.]+)\\.$",
      }),
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.profile.name).toBeUndefined();
    expect(res.profile.flags).toBe("");
    expect(res.profile.directionWords).toEqual({ credit: "CR", debit: "DR" });
  });

  it("allows custom direction words", () => {
    const res = loadProfile(
      JSON.stringify({
        pattern:
          "^(?<direction>IN|OUT)\\s+(?<amount>[0-9,.]+)\\s+bal\\s+(?<balance>[0-9,.]+)$",
        directionWords: { in: "CR", out: "DR" },
      }),
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.profile.directionWords.in).toBe("CR");
    expect(res.profile.directionWords.out).toBe("DR");
  });
});

describe("loadProfile - typed failures", () => {
  it("rejects malformed JSON", () => {
    const res = loadProfile("{not json");
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe("PROFILE_BAD_JSON");
    expect(res.message).toContain("not valid JSON");
  });

  it("rejects a non-object root (arrays, strings, numbers)", () => {
    for (const bad of ["[]", '"x"', "42", "null"]) {
      const res = loadProfile(bad);
      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.code).toBe("PROFILE_NOT_OBJECT");
    }
  });

  it("rejects a missing or non-string pattern", () => {
    expect(loadProfile("{}")).toMatchObject({ ok: false, code: "PROFILE_MISSING_PATTERN" });
    expect(loadProfile('{"pattern": 42}')).toMatchObject({
      ok: false,
      code: "PROFILE_MISSING_PATTERN",
    });
  });

  it("rejects a pattern that fails to compile as a RegExp", () => {
    const res = loadProfile('{"pattern": "(?<direction>unclosed"}');
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe("PROFILE_BAD_PATTERN");
    expect(res.message).toContain("compile");
  });

  it("rejects unsupported regex flags", () => {
    const res = loadProfile(
      JSON.stringify({
        pattern: "(?<direction>a)",
        flags: "giq", // q is invalid; g is stripped silently
      }),
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe("PROFILE_BAD_PATTERN");
  });

  it("rejects a missing direction named group", () => {
    const res = loadProfile(
      JSON.stringify({
        pattern: "^(?<amount>[0-9,.]+)\\s+(?<balance>[0-9,.]+)$",
      }),
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe("PROFILE_MISSING_GROUP");
    expect(res.message).toContain("direction");
  });

  it("rejects a missing amount named group", () => {
    const res = loadProfile(
      JSON.stringify({
        pattern: "^(?<direction>\\w+)\\s+(?<balance>[0-9,.]+)$",
      }),
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe("PROFILE_MISSING_GROUP");
    expect(res.message).toContain("amount");
  });

  it("rejects a missing balance named group", () => {
    const res = loadProfile(
      JSON.stringify({
        pattern: "^(?<direction>\\w+)\\s+(?<amount>[0-9,.]+)$",
      }),
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe("PROFILE_MISSING_GROUP");
    expect(res.message).toContain("balance");
  });

  it("rejects invalid directionWords (wrong target, non-object)", () => {
    const badWords = JSON.stringify({
      pattern: "^(?<direction>\\w+)\\s+(?<amount>[0-9,.]+)\\s+(?<balance>[0-9,.]+)$",
      directionWords: { credit: "XX" },
    });
    expect(loadProfile(badWords)).toMatchObject({ ok: false, code: "PROFILE_BAD_DIRECTION_WORDS" });

    const badShape = JSON.stringify({
      pattern: "^(?<direction>\\w+)\\s+(?<amount>[0-9,.]+)\\s+(?<balance>[0-9,.]+)$",
      directionWords: ["credit"],
    });
    expect(loadProfile(badShape)).toMatchObject({ ok: false, code: "PROFILE_BAD_DIRECTION_WORDS" });
  });
});
