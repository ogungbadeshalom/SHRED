// CLI tests for --json and --strict (issue #7, plan section 8).
//
// --json prints the same report machine-readable. ALL money is emitted as
// JSON strings — kobo plus a formatted naira string — because bigint cannot
// survive JSON.stringify (plan rule 3); a named test pins that.
// --strict changes the exit code only: 1 unless the final status is
// COMPLETE, 0 otherwise. Exit codes otherwise: 0 any status, 2 bad usage or
// unreadable input. Per-line parse errors never stop the run in either mode.
import { describe, it, expect, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildJsonReport, type PipelineData } from "../src/report.js";

// Subprocess tests (tsx cold start ~1-2s per spawn; see cli.test.ts).
vi.setConfig({ testTimeout: 30_000 });

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const DEMO = fileURLToPath(new URL("../demo/sample-alerts.txt", import.meta.url));

// A V8 stack trace has lines like "    at foo (file.ts:1:2)".
const STACK_TRACE_RE = /^\s+at .*/m;

function run(args: string[], stdin?: string): {
  status: number;
  stdout: string;
  stderr: string;
} {
  const res = spawnSync(process.execPath, ["--import", "tsx", CLI, ...args], {
    encoding: "utf8",
    input: stdin,
    timeout: 60_000,
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  });
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

/** Run the CLI with --json and return the parsed report object. */
function runJson(args: string[], stdin?: string): {
  status: number;
  stderr: string;
  json: unknown;
} {
  const res = run(["--json", ...args], stdin);
  let json: unknown;
  expect(() => {
    json = JSON.parse(res.stdout);
  }, `stdout is not valid JSON (exit ${res.status}): ${res.stdout.slice(0, 400)}`).not.toThrow();
  return { status: res.status, stderr: res.stderr, json: json! };
}

/** A money object must carry kobo and naira as JSON strings. */
type Money = { kobo: string; naira: string };

function expectMoney(m: unknown, what: string): void {
  expect(m, what).toBeTypeOf("object");
  const o = m as Record<string, unknown>;
  expect(o.kobo, `${what}.kobo must be a JSON string, not a number`).toBeTypeOf("string");
  // Minus is allowed: with --allow-overdraft a derived balanceBefore can be
  // negative, and it must still be a plain string, never a float.
  expect(o.kobo as string, `${what}.kobo must be an integer kobo string`).toMatch(/^-?\d+$/);
  expect(o.naira, `${what}.naira must be a formatted naira string`).toBeTypeOf("string");
  expect(o.naira as string, `${what}.naira must have two decimals`).toMatch(/^-?\d[\d,]*\.\d{2}$/);
}

describe("cli --json", () => {
  it("prints a parseable JSON report for the demo file and exits 0", () => {
    const { status, stderr, json } = runJson([DEMO]);
    expect(status).toBe(0);
    expect(stderr).toBe("");
    const r = json as Record<string, unknown>;
    expect(r.status).toBe("COMPLETE");
    expect(r.alertsRead).toBe(12);
    expect(r.dropped).toBe(0);
    expect(r.duplicatesRemoved).toBe(0);
    expect(Array.isArray(r.timelines)).toBe(true);
  });

  it("emits ALL money as kobo strings plus formatted naira strings (bigint-safe, never a serialisation failure)", () => {
    // 25,000.00 naira = 2,500,000 kobo; balanceAfter 61,240.50; derived
    // balanceBefore 36,240.50 — all three must be string kobo + naira.
    const { status, json } = runJson(["-"], "CR 25000.00 61240.50\n");
    expect(status).toBe(0);
    const r = json as {
      timelines: Array<{ kind: string; alerts: Array<Record<string, unknown>> }>;
    };
    expect(r.timelines).toHaveLength(1);
    const a = r.timelines[0]!.alerts[0] as Record<string, unknown>;
    expect(a.id).toBe("a1");
    expect(a.direction).toBe("CR");
    expectMoney(a.amount, "amount");
    expectMoney(a.balanceBefore, "balanceBefore");
    expectMoney(a.balanceAfter, "balanceAfter");
    expect((a.amount as Money).kobo).toBe("2500000");
    expect((a.amount as Money).naira).toBe("25,000.00");
    expect((a.balanceAfter as Money).naira).toBe("61,240.50");
    expect((a.balanceBefore as Money).naira).toBe("36,240.50");
    // The CLI already serialised this successfully (JSON.parse above); the
    // kobo-as-string shape is what makes that possible with bigint money.
  });

  it("lists parse problems with line numbers and still processes good lines", () => {
    const { status, json } = runJson(["-"], "CR 1.00 2.00\nXX 1.00 2.00\nCR 1.00 3.00\n");
    expect(status).toBe(0); // per-line problems never stop the run
    const r = json as {
      status: string;
      alertsRead: number;
      parseProblems: Array<Record<string, unknown>>;
      timelines: Array<{ alerts: Array<{ id: string }> }>;
    };
    expect(r.parseProblems).toHaveLength(1);
    expect(r.parseProblems[0]!.line).toBe(2);
    expect(r.alertsRead).toBe(2);
    expect(r.timelines[0]!.alerts.map((a) => a.id)).toEqual(["a1", "a2"]);
  });

  it("reports the same data as the text report (equivalence)", () => {
    const text = run([DEMO]);
    const { json } = runJson([DEMO]);
    const r = json as {
      status: string;
      flags: string[];
      alertsRead: number;
      dropped: number;
      duplicatesRemoved: number;
      timelines: Array<{ kind: string; alerts: Array<Record<string, unknown>> }>;
    };
    expect(text.status).toBe(0);
    expect(text.stdout).toContain(`Alerts read: ${r.alertsRead}`);
    expect(text.stdout).toContain(`Status: ${r.status}`);
    // Timeline rows in the same order with the same ids/directions/amounts.
    const rows = text.stdout
      .split("\n")
      .filter((l) => /^\s+\d+\.\s+a\d+\s+[CRD]{2}\s/.test(l))
      .map((l) => l.trim());
    expect(rows.length).toBeGreaterThan(0);
    const jsonRows = r.timelines[0]!.alerts.map(
      (a) =>
        `${a.id}  ${a.direction}  ${(a.amount as Money).naira}  ${(a.balanceBefore as Money).naira} -> ${(a.balanceAfter as Money).naira}`,
    );
    expect(rows.length).toBe(jsonRows.length);
    for (let i = 0; i < rows.length; i++) {
      // The text row has the same id, direction and money figures (its
      // trailing (ts)/(day ...) marker is not part of the JSON row).
      expect(rows[i]!).toContain(jsonRows[i]!.split("  ")[0]!);
      expect(rows[i]!).toContain((r.timelines[0]!.alerts[i]!.amount as Money).naira);
    }
  });

  it("keeps stderr clean and never prints a stack trace for garbage input", () => {
    const res = run(["--json", "-"], "total garbage\n%%% CR CR\n");
    expect(res.status).toBe(0);
    expect(res.stderr).toBe("");
    const r = JSON.parse(res.stdout) as { status: string; parseProblems: unknown[] };
    expect(r.status).toBe("INVALID");
    expect(r.parseProblems.length).toBeGreaterThan(0);
    expect(res.stderr).not.toMatch(STACK_TRACE_RE);
  });

  it("reports duplicates with lines in JSON", () => {
    const { status, json } = runJson(["-"], "CR 100.00 200.00 ref=R1\nCR 100.00 200.00 ref=R1\n");
    expect(status).toBe(0);
    const r = json as {
      status: string;
      flags: string[];
      duplicatesRemoved: number;
      duplicates: {
        removed: Array<Record<string, unknown>>;
        possible: unknown[];
      };
    };
    expect(r.status).toBe("COMPLETE");
    expect(r.flags).toContain("DUPLICATES");
    expect(r.duplicatesRemoved).toBe(1);
    expect(r.duplicates.removed[0]!.id).toBe("a2");
    expect(r.duplicates.removed[0]!.line).toBe(2);
    expect(r.duplicates.removed[0]!.duplicateOf).toBe("a1");
    expect(r.duplicates.removed[0]!.duplicateOfLine).toBe(1);
  });

  it("handles empty stdin: exit 0, COMPLETE, no timelines", () => {
    const { status, json } = runJson(["-"], "");
    expect(status).toBe(0);
    const r = json as { status: string; alertsRead: number; timelines: unknown[] };
    expect(r.status).toBe("COMPLETE");
    expect(r.alertsRead).toBe(0);
    expect(r.timelines).toHaveLength(0);
  });

  it("carries the Step 5 tsConflict block (ids + breaks) when the ts order contradicts the chain (issue #13)", () => {
    const input =
      "CR 100.00 200.00 ts=2026-11-03T12:00:00Z\nCR 100.00 300.00 ts=2026-11-03T13:00:00Z\nDR 150.00 150.00 ts=2026-11-03T11:00:00Z\n";
    const { status, json } = runJson(["-"], input);
    expect(status).toBe(0);
    const r = json as {
      status: string;
      flags: string[];
      timelines: Array<{
        kind: string;
        alerts: Array<{ id: string }>;
        tsConflict?: {
          balanceOrder: string[];
          tsOrder: string[];
          breaks: number[];
          strictBreaks: number[];
        };
      }>;
    };
    expect(r.status).toBe("COMPLETE");
    expect(r.flags).toContain("TIMESTAMP_CONFLICT");
    expect(r.timelines).toHaveLength(1);
    const c = r.timelines[0]!.tsConflict;
    expect(c).toBeDefined();
    // Balance chain: a1, a2, a3. Ts order: a3 (11:00) first.
    expect(c!.balanceOrder).toEqual(["a1", "a2", "a3"]);
    expect(c!.tsOrder).toEqual(["a3", "a1", "a2"]);
    expect(c!.breaks).toEqual([0]);
    expect(c!.strictBreaks).toEqual([0]);
  });

  it("omits tsConflict when the ts order agrees with the chain (issue #13)", () => {
    const input =
      "CR 100.00 200.00 ts=2026-11-03T10:00:00Z\nDR 40.00 160.00 ts=2026-11-03T11:00:00Z\n";
    const { status, json } = runJson(["-"], input);
    expect(status).toBe(0);
    const r = json as {
      flags: string[];
      timelines: Array<{ tsConflict?: unknown }>;
    };
    expect(r.flags).not.toContain("TIMESTAMP_CONFLICT");
    expect(r.timelines[0]!.tsConflict).toBeUndefined();
  });

  it("flags UNTAGGED_ACCOUNTS when tagged and untagged alerts share one run (issue #13)", () => {
    const { status, json } = runJson(["-"], "CR 100.00 200.00 acct=1111\nCR 50.00 250.00\n");
    expect(status).toBe(0);
    const r = json as { status: string; flags: string[]; timelines: unknown[] };
    expect(r.status).toBe("COMPLETE");
    expect(r.flags).toContain("UNTAGGED_ACCOUNTS");
    // Still two separate timelines — flagged, never merged.
    expect(r.timelines).toHaveLength(2);
  });

  it("exit 2 with stderr message and NO stdout JSON on bad usage", () => {
    const res = run(["--json", "--bogus", DEMO]);
    expect(res.status).toBe(2);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("unknown option");
    expect(res.stderr).not.toMatch(STACK_TRACE_RE);
  });

  it("exit 2 with stderr message and NO stdout JSON on unreadable input", () => {
    const res = run(["--json", "no-such-file-xyz.txt"]);
    expect(res.status).toBe(2);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("cannot read");
    expect(res.stderr).not.toMatch(STACK_TRACE_RE);
  });

  it("reports a budget_cut ambiguity honestly in JSON instead of crashing (issue #55)", () => {
    // 54-alert loop-chain, chain edges FIRST: the deterministic walk strands
    // every 2-loop behind a later bridge, so the default step budget cuts the
    // search before ONE full ordering is found and countOrderings returns
    // kind "budget_cut" (src/ambiguity.ts). The text report notes it and
    // exits 0; --json must serialise the same honest block, not fall into
    // the counted branch (evidence undefined -> TypeError -> exit 2).
    const B = (i: number): bigint => BigInt(1_000_000 + i * 10_000);
    const lines: string[] = [];
    for (let i = 1; i <= 10; i++) lines.push(`CR ${B(i) - B(i - 1)} ${B(i)}`); // bridges
    for (let i = 0; i <= 10; i++) {
      for (let j = 1; j <= 2; j++) {
        const delta = BigInt(j) * 100n;
        lines.push(`CR ${delta} ${B(i) + delta}`); // loop up
        lines.push(`DR ${delta} ${B(i)}`); // loop down
      }
    }
    expect(lines).toHaveLength(54);
    const input = lines.join("\n") + "\n";

    // Text mode is the honest baseline: exit 0 with the note.
    const text = run(["-"], input);
    expect(text.status).toBe(0);
    expect(text.stdout).toContain("ambiguity check incomplete");

    // JSON mode: exit 0 and the budget_cut block, exactly two fields —
    // nothing pretended (no orderingCount, no evidence, no "counted").
    const { status, json } = runJson(["-"], input);
    expect(status).toBe(0);
    const r = json as {
      status: string;
      timelines: Array<{ kind: string; ambiguity: Record<string, unknown> }>;
    };
    expect(r.status).toBe("COMPLETE");
    expect(r.timelines[0]!.kind).toBe("trail");
    expect(r.timelines[0]!.ambiguity).toEqual({ kind: "budget_cut", edges: 54 });
  });

  it("pins the ambiguity block for an AMBIGUOUS circuit — all money as strings (issue #54)", () => {
    // Two CR alerts share balances 100.00 -> 600.00 (two valid orderings);
    // distinct refs keep dedupe from eating the twins. The ambiguity block
    // is load-bearing for --json consumers: its shape is pinned here.
    const input = [
      "CR 500.00 600.00 ref=UP1",
      "DR 500.00 100.00 ref=DOWN",
      "CR 500.00 600.00 ref=UP2",
      "",
    ].join("\n");
    const { status, json } = runJson(["-"], input);
    expect(status).toBe(0);
    const r = json as {
      status: string;
      flags: string[];
      timelines: Array<{ kind: string; ambiguity: Record<string, unknown> }>;
    };
    expect(r.status).toBe("AMBIGUOUS");
    // The headline alone carries AMBIGUOUS; the flag SET stays empty (the
    // flag list holds reconstruction flags, and a counted search raises none).
    expect(r.flags).toEqual([]);
    const amb = r.timelines[0]!.ambiguity;
    expect(amb.kind).toBe("counted");
    expect(amb.ambiguous).toBe(true);
    expect(amb.orderingCount).toBe(2);
    expect(amb.searchComplete).toBe(true);
    expect(amb.proven).toBe(false);
    expect(amb.evidence).toBe("none");
    // firstDivergence names the position and BOTH alternative alerts, with
    // amounts as JSON strings (kobo + naira) — never a JSON number.
    const fd = amb.firstDivergence as {
      position: number;
      alertA: Record<string, unknown>;
      alertB: Record<string, unknown>;
    };
    expect(fd.position).toBe(0);
    for (const side of [fd.alertA, fd.alertB]) {
      expect(side.id).toMatch(/^a\d$/);
      expect(["CR", "DR"]).toContain(side.direction);
      expectMoney(side.amount, "firstDivergence amount");
      expect((side.amount as Money).kobo).toBe("50000");
    }
    expect([fd.alertA.id, fd.alertB.id]).toEqual(["a1", "a3"]);
  });

  it("pins the no_trail timeline entry shape via buildJsonReport — kind + reason, NO alerts key (issue #54)", () => {
    // Through the CLI a no_trail group is unreachable since #6: reconstruct
    // gap-fills every failed existence check into kind "segments" (and the
    // empty trail case returns kind "trail"). The shape is still part of the
    // buildJsonReport contract — report.ts:631 maps a no_trail group to
    // exactly { kind, reason } — so it is pinned at the unit level with the
    // same builder the CLI calls.
    const data: PipelineData = {
      alertsRead: 2,
      parseProblems: [],
      normaliseProblems: [],
      dedupe: { kept: [], removed: [], possible: [] },
      perGroup: [
        {
          kind: "no_trail",
          reason: "balances do not chain into one continuous history (alerts are missing)",
        },
      ],
      ambiguity: [],
      tsChecks: [],
      yearGiven: false,
    };
    const parsed = JSON.parse(
      buildJsonReport(data, "GAPS", ["GAPS"], []),
    ) as { timelines: Array<Record<string, unknown>> };
    expect(parsed.timelines).toHaveLength(1);
    const entry = parsed.timelines[0]!;
    // Exactly the two keys — "alerts" must NOT exist on a no_trail entry.
    expect(Object.keys(entry).sort()).toEqual(["kind", "reason"]);
    expect(entry.kind).toBe("no_trail");
    expect(entry.reason).toBe(
      "balances do not chain into one continuous history (alerts are missing)",
    );
  });

  it("pins balanceProblems[{line, code, message}] for overdraft rejections (issue #54)", () => {
    // Without --allow-overdraft, a CR that implies a negative balance before
    // is rejected per line; the JSON must list it with correct line numbers.
    const input = "CR 100.00 50.00\nCR 50.00 250.00\n";
    const { status, json } = runJson(["-"], input);
    expect(status).toBe(0);
    const r = json as {
      status: string;
      dropped: number;
      balanceProblems: Array<Record<string, unknown>>;
    };
    expect(r.status).toBe("INVALID");
    expect(r.dropped).toBe(1);
    expect(r.balanceProblems).toHaveLength(1);
    expect(r.balanceProblems[0]!.line).toBe(1);
    expect(r.balanceProblems[0]!.code).toBe("NEGATIVE_BALANCE");
    expect(r.balanceProblems[0]!.message).toContain("negative balance before");
  });

  it("exit 2 with a clear message when the input exceeds the line cap (no report, no stack trace)", () => {    // 200,001 lines is a rejection (plan section 9): clear message, exit 2.
    const input = "CR 1.00 2.00\n".repeat(200_001);
    const res = run(["-"], input);
    expect(res.status).toBe(2);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("200,001");
    expect(res.stderr).toContain("cap");
    expect(res.stderr).not.toMatch(STACK_TRACE_RE);
    const asJson = run(["--json", "-"], input);
    expect(asJson.status).toBe(2);
    expect(asJson.stdout).toBe("");
    expect(asJson.stderr).toContain("cap");
  });
});

describe("cli --strict", () => {
  it("exits 0 under --strict when the status is COMPLETE", () => {
    const { status, stdout, stderr } = run(["--strict", DEMO]);
    expect(status).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain("Status: COMPLETE");
  });

  it("exits 0 under --strict even with the DUPLICATES flag (status is still COMPLETE)", () => {
    const { status } = run(
      ["--strict", "-"],
      "CR 100.00 200.00 ref=R1\nCR 100.00 200.00 ref=R1\n",
    );
    expect(status).toBe(0);
  });

  it("exits 1 under --strict on GAPS input; 0 without --strict", () => {
    const input = "CR 10.00 100.50 acct=1111\nCR 10.00 120.50 acct=1111\n";
    const strict = run(["--strict", "-"], input);
    expect(strict.status).toBe(1);
    expect(strict.stdout).toContain("Status: GAPS");
    const lenient = run(["-"], input);
    expect(lenient.status).toBe(0);
  });

  it("exits 1 under --strict on AMBIGUOUS input", () => {
    const input = [
      "CR 500.00 600.00 ref=UP1",
      "DR 500.00 100.00 ref=DOWN",
      "CR 500.00 600.00 ref=UP2",
      "",
    ].join("\n");
    const { status, stdout } = run(["--strict", "-"], input);
    expect(status).toBe(1);
    expect(stdout).toContain("Status: AMBIGUOUS");
  });

  it("exits 1 under --strict when alerts were dropped (INVALID)", () => {
    const { status, stdout } = run(["--strict", "-"], "garbage one\nCR 1.00 2.00\n");
    expect(status).toBe(1);
    expect(stdout).toContain("Status: INVALID");
  });

  it("exits 1 under --strict --json while stdout stays valid JSON", () => {
    const input = "CR 10.00 100.50 acct=1111\nCR 10.00 120.50 acct=1111\n";
    const { status, json } = runJson(["--strict", "-"], input);
    expect(status).toBe(1);
    expect((json as Record<string, unknown>).status).toBe("GAPS");
  });

  it("empty stdin under --strict is COMPLETE, so exit 0", () => {
    const { status } = run(["--strict", "-"], "");
    expect(status).toBe(0);
  });

  it("exit 2 still wins under --strict for bad usage and unreadable input", () => {
    expect(run(["--strict", "--bogus"]).status).toBe(2);
    expect(run(["--strict", "no-such-file-xyz.txt"]).status).toBe(2);
  });
});
