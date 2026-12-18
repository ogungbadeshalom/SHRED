// CLI tests for --profile / --year (issue #15) plus the ExampleBank
// equivalence demo: the profile demo must reconstruct the same history as
// the plain-format demo.
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const DEMO = fileURLToPath(new URL("../demo/sample-alerts.txt", import.meta.url));
const DEMO_PROFILE = fileURLToPath(
  new URL("../demo/sample-alerts-profile.txt", import.meta.url),
);
const EXAMPLEBANK = fileURLToPath(new URL("../profiles/examplebank.json", import.meta.url));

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
  });
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

/** Extract "id  DIRECTION amount  before -> after" tuples from a report. */
function timelineRows(report: string): string[] {
  return report
    .split("\n")
    .filter((l) => /^\s+\d+\.\s+a\d+\s+[CRD]{2}\s/.test(l))
    .map((l) => l.trim())
    // The trailing marker differs by design ((ts) vs (day MM-DD)); the
    // reconstruction — ids, directions, amounts, balances — must match.
    .map((l) => l.replace(/\s+\((?:ts|day [^)]+)\)$/, ""));
}

describe("cli --profile", () => {
  it("parses the ExampleBank demo file and reconstructs the timeline, exit 0", () => {
    const { status, stdout, stderr } = run([DEMO_PROFILE, "--profile", EXAMPLEBANK]);
    expect(status).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain("Shred report");
    expect(stdout).toContain("Status: COMPLETE");
    expect(stdout).toContain("Alerts read: 12");
    expect(stdout).toMatch(/a1\b.*CR.*25,000\.00/s);
  });

  it(
    "equivalence: profile demo reconstructs identically to the plain demo",
    () => {
    const plain = run([DEMO]);
    const profile = run([DEMO_PROFILE, "--profile", EXAMPLEBANK]);
    expect(plain.status).toBe(0);
    expect(profile.status).toBe(0);
    const plainRows = timelineRows(plain.stdout);
    const profileRows = timelineRows(profile.stdout);
    expect(profileRows.length).toBeGreaterThan(0);
    // Same ids, directions, amounts, before->after balances; only the
    // day marker may differ between formats.
    expect(profileRows).toEqual(plainRows);
    },
    120_000, // two tsx subprocess spawns; cold starts can exceed vitest's 5s default
  );

  it("exit 2, clear message, no stack trace when the profile file is missing", () => {
    const { status, stdout, stderr } = run([DEMO, "--profile", "no-such-profile.json"]);
    expect(status).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain("cannot read profile");
    expect(stderr).not.toMatch(STACK_TRACE_RE);
  });

  it("exit 2 for bad profile JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "shred-prof-"));
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{not json");
    const { status, stderr } = run([DEMO, "--profile", bad]);
    expect(status).toBe(2);
    expect(stderr).toContain("not valid JSON");
    expect(stderr).not.toMatch(STACK_TRACE_RE);
    rmSync(dir, { recursive: true, force: true });
  });

  it("exit 2 for a profile missing a required named group", () => {
    const dir = mkdtempSync(join(tmpdir(), "shred-prof-"));
    const bad = join(dir, "nogroups.json");
    writeFileSync(bad, JSON.stringify({ pattern: "^(?<direction>Credit)$" }));
    const { status, stderr } = run([DEMO, "--profile", bad]);
    expect(status).toBe(2);
    expect(stderr).toContain("missing required named group");
    expect(stderr).not.toMatch(STACK_TRACE_RE);
    rmSync(dir, { recursive: true, force: true });
  });

  it("per-line profile failures do not stop the run", () => {
    const dir = mkdtempSync(join(tmpdir(), "shred-prof-"));
    const input = join(dir, "in.txt");
    writeFileSync(
      input,
      [
        "ExampleBank: Credit NGN 100.00 Bal NGN 200.00.",
        "garbage line",
        "ExampleBank: Debit NGN 50.00 Bal NGN 150.00.",
        "",
      ].join("\n"),
    );
    const { status, stdout } = run([input, "--profile", EXAMPLEBANK]);
    expect(status).toBe(0);
    expect(stdout).toContain("line 2");
    // "Alerts read" counts successfully parsed alerts (2 of 4 lines; one
    // garbage line skipped, blank line ignored) — same semantics as plain.
    expect(stdout).toContain("Alerts read: 2");
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("cli --year", () => {
  it("rejects a non-4-digit year with exit 2", () => {
    const { status, stderr } = run(["-", "--year", "26"]);
    expect(status).toBe(2);
    expect(stderr).toContain("--year");
    expect(stderr).not.toMatch(STACK_TRACE_RE);
  });

  it("with --year, coarse day keys resolve and no coarse warning appears", () => {
    const input = "CR 100.00 200.00 date=11-03\nCR 50.00 250.00 date=11-05\n";
    const { status, stdout, stderr } = run(["-", "--year", "2026"], input);
    expect(status).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain("(day 2026-11-03)");
    expect(stdout).not.toContain("coarse");
  });

  it("without --year, coarse day keys warn; a single distinct key does not warn about year-end", () => {
    const input = "CR 100.00 200.00 date=11-03\nCR 50.00 250.00 date=11-05\n";
    const { status, stdout } = run(["-"], input);
    expect(status).toBe(0);
    expect(stdout).toContain("(day 11-03)");
    expect(stdout).toContain("Warning: dates are day-of-year coarse");
    expect(stdout).toContain("could cross a year end");
  });

  it("a single distinct coarse key warns coarse but not about year-end crossing", () => {
    const input = "CR 100.00 200.00 date=11-03\nCR 50.00 250.00 date=11-03\n";
    const { stdout } = run(["-"], input);
    expect(stdout).toContain("day-of-year coarse");
    expect(stdout).not.toContain("could cross a year end");
  });

  it("full YYYY-MM-DD dates neither warn nor need --year", () => {
    const input = "CR 100.00 200.00 date=2026-11-03\n";
    const { stdout } = run(["-"], input);
    expect(stdout).not.toContain("Warning");
    expect(stdout).toContain("(day 2026-11-03)");
  });

  it("--year also resolves profile-format coarse dates", () => {
    const { status, stdout } = run([DEMO_PROFILE, "--profile", EXAMPLEBANK, "--year", "2026"]);
    expect(status).toBe(0);
    expect(stdout).toContain("(day 2026-11-03)");
    expect(stdout).not.toContain("day-of-year coarse");
  });
});

describe("cli - plain format stays the default", () => {
  it("no --profile flag still parses plain input exactly as before", () => {
    const { status, stdout, stderr } = run([DEMO]);
    expect(status).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain("Status: COMPLETE");
  });
});
