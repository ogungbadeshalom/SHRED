import { describe, it, expect } from "vitest";
import { normalise } from "../src/normalise.js";
import type { ParsedAlert } from "../src/parse.js";

// Helper: build a ParsedAlert the way parseText would (no balanceBefore yet).
let nextLine = 1;
function parsed(
  direction: "CR" | "DR",
  amountKobo: bigint,
  balanceAfterKobo: bigint,
  extra?: Partial<Pick<ParsedAlert, "ts" | "day" | "ref" | "acct">>,
): ParsedAlert {
  const a: ParsedAlert = {
    id: "a0", // normalise re-assigns ids; this stub value must never survive
    line: nextLine++,
    direction,
    amount: amountKobo,
    balanceAfter: balanceAfterKobo,
    raw: `${direction} ${amountKobo} ${balanceAfterKobo}`,
  };
  if (extra?.ts !== undefined) a.ts = extra.ts;
  if (extra?.day !== undefined) a.day = extra.day;
  if (extra?.ref !== undefined) a.ref = extra.ref;
  if (extra?.acct !== undefined) a.acct = extra.acct;
  return a;
}

describe("normalise - balanceBefore derivation", () => {
  it("derives balanceBefore = balanceAfter - signed for a credit", () => {
    // CR 25,000.00 into 61,240.50 means before was 36,240.50
    const { alerts, problems } = normalise([
      parsed("CR", 2_500_000n, 6_124_050n),
    ]);
    expect(problems).toEqual([]);
    expect(alerts).toHaveLength(1);
    expect((alerts[0] as { balanceBefore: bigint }).balanceBefore).toBe(
      3_624_050n,
    );
  });

  it("derives balanceBefore = balanceAfter - signed for a debit", () => {
    // DR 1,500.00 leaving 59,740.50 means before was 61,240.50
    const { alerts, problems } = normalise([
      parsed("DR", 150_000n, 5_974_050n),
    ]);
    expect(problems).toEqual([]);
    expect((alerts[0] as { balanceBefore: bigint }).balanceBefore).toBe(
      6_124_050n,
    );
  });

  it("handles a balance of exactly zero (not negative)", () => {
    // DR everything leaves 0.00: valid, no problem.
    const { alerts, problems } = normalise([parsed("DR", 500n, 0n)]);
    expect(problems).toEqual([]);
    expect((alerts[0] as { balanceBefore: bigint }).balanceBefore).toBe(500n);
  });

  // Plan §9 names "balance exactly zero". Off-by-one risk: a check written as
  // balance <= 0 would reject a legitimate 0.00 after a full withdrawal. Pin
  // BOTH sides of the edge: balanceAfter 0.00 valid, balanceBefore 0.00 valid.
  it("keeps an alert whose balanceAfter is exactly 0.00", () => {
    const { alerts, problems } = normalise([parsed("DR", 5_000n, 0n)]);
    expect(problems).toEqual([]); // must NOT be a NEGATIVE_BALANCE problem
    expect(alerts).toHaveLength(1);
    expect((alerts[0] as { balanceAfter: bigint }).balanceAfter).toBe(0n);
    expect((alerts[0] as { balanceBefore: bigint }).balanceBefore).toBe(5_000n);
  });

  it("keeps an alert whose balanceBefore is exactly 0.00", () => {
    const { alerts, problems } = normalise([parsed("CR", 3_000n, 3_000n)]);
    expect(problems).toEqual([]);
    expect(alerts).toHaveLength(1);
    expect((alerts[0] as { balanceBefore: bigint }).balanceBefore).toBe(0n);
  });
});

describe("normalise - negative balance rejection", () => {
  it("rejects an alert whose derived balanceBefore is negative, with its line number", () => {
    // A credit of 100.00 landing on a 50.00 balance would mean before = -50.00
    const bad = parsed("CR", 10_000n, 5_000n);
    const good = parsed("CR", 100n, 200n);
    const { alerts, problems } = normalise([bad, good]);
    expect(alerts).toHaveLength(1);
    expect((alerts[0] as ParsedAlert).line).toBe(good.line);
    expect(problems).toHaveLength(1);
    const p = problems[0] as { line: number; code: string; message: string };
    expect(p.line).toBe(bad.line);
    expect(p.code).toBe("NEGATIVE_BALANCE");
    expect(p.message).toContain("-50.00");
  });

  it("keeps overdrafting alerts when allowOverdraft is set", () => {
    const bad = parsed("CR", 10_000n, 5_000n); // before = -50.00
    const { alerts, problems } = normalise([bad], { allowOverdraft: true });
    expect(problems).toEqual([]);
    expect(alerts).toHaveLength(1);
    expect((alerts[0] as { balanceBefore: bigint }).balanceBefore).toBe(-5_000n);
  });
});

describe("normalise - ids and line numbers", () => {
  it("reassigns ids a1..aN over surviving alerts in input order", () => {
    const dropped = parsed("CR", 9_999_999n, 1n); // overdrafts, dropped
    const keep1 = parsed("CR", 100n, 200n);
    const keep2 = parsed("DR", 50n, 150n);
    const { alerts } = normalise([dropped, keep1, keep2]);
    expect(alerts.map((a) => (a as ParsedAlert).id)).toEqual(["a1", "a2"]);
    expect((alerts[0] as ParsedAlert).line).toBe(keep1.line);
    expect((alerts[1] as ParsedAlert).line).toBe(keep2.line);
  });

  it("carries optional fields (ts, day, ref, acct) through untouched", () => {
    const a = parsed("CR", 100n, 200n, {
      ts: 1_793_846_400_000,
      day: "11-03",
      ref: "R1",
      acct: "1234",
    });
    const { alerts } = normalise([a]);
    const out = alerts[0] as ParsedAlert;
    expect(out.ts).toBe(1_793_846_400_000);
    expect(out.day).toBe("11-03");
    expect(out.ref).toBe("R1");
    expect(out.acct).toBe("1234");
  });
});

describe("normalise - empty input", () => {
  it("returns empty results for no alerts", () => {
    const { alerts, problems } = normalise([]);
    expect(alerts).toEqual([]);
    expect(problems).toEqual([]);
  });
});
