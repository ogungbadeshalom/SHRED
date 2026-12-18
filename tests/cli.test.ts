import { describe, it, expect, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Each CLI test spawns real `node --import tsx` subprocesses, and tsx cold
// start costs 1.0-2.0s per spawn on the dev machine (measured, issue #29) —
// the two-spawn overdraft test can reach ~5.7s when vitest's parallel forks
// contend with those children on a 4-core box, tripping the default 5s
// per-test timeout. Scope a generous 30s timeout to THIS FILE ONLY so the
// default stays sharp for pure tests. A genuinely hung CLI is still bounded
// by spawnSync's own 60s child timeout below.
vi.setConfig({ testTimeout: 30_000 });

// The CLI is exercised as a real subprocess (tsx), because exit codes and
// stderr discipline are the contract: bad input must exit 2 with a clear
// message and NEVER a stack trace (plan rule 5, section 8).
const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const DEMO = fileURLToPath(new URL("../demo/sample-alerts.txt", import.meta.url));

// A V8 stack trace has lines like "    at foo (file.ts:1:2)". Match only
// those, anchored to line start, so ordinary sentences containing "at "
// (e.g. the usage text) don't false-positive.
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

describe("cli - happy path", () => {
  it("prints the report timeline for the demo file and exits 0", () => {
    const { status, stdout, stderr } = run([DEMO]);
    expect(status).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain("Shred report");
    expect(stdout).toContain("Status: COMPLETE");
    expect(stdout).toContain("12"); // alert count
    // Timeline lists alerts in order with ids.
    expect(stdout).toMatch(/a1\b.*CR.*25,000\.00/s);
  });

  it("reads stdin when given -", () => {
    const input = "CR 100.00 200.00\nCR 50.00 250.00\n";
    const { status, stdout, stderr } = run(["-"], input);
    expect(status).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain("Shred report");
    expect(stdout).toContain("COMPLETE");
    expect(stdout).toMatch(/a1\b.*CR.*100\.00/s);
    expect(stdout).toMatch(/a2\b.*CR.*50\.00/s);
  });

  it("shows parse problems with line numbers and still processes good lines", () => {
    const input = "CR 1.00 2.00\nXX 1.00 2.00\nCR 1.00 3.00\n";
    const { status, stdout } = run(["-"], input);
    expect(status).toBe(0); // parse errors on individual lines do not stop the run
    expect(stdout).toContain("line 2");
    expect(stdout).toContain("3"); // 2 alerts read
  });
});

describe("cli - bad usage and unreadable input (exit 2)", () => {
  it("exits 2 with a clear message when no argument is given", () => {
    const { status, stdout, stderr } = run([]);
    expect(status).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain("usage");
    expect(stderr).not.toMatch(STACK_TRACE_RE); // no stack trace
  });

  it("exits 2 with a clear message when the file does not exist", () => {
    const { status, stderr } = run(["no-such-file-xyz.txt"]);
    expect(status).toBe(2);
    expect(stderr).toContain("cannot read");
    expect(stderr).not.toMatch(STACK_TRACE_RE); // no stack trace
  });

  it("exits 2 on an unknown flag", () => {
    const { status, stderr } = run(["--bogus", DEMO]);
    expect(status).toBe(2);
    expect(stderr).toContain("unknown option");
    expect(stderr).not.toMatch(STACK_TRACE_RE); // no stack trace
  });

  it("never prints a stack trace for garbage input", () => {
    const { status, stdout, stderr } = run(["-"], "total garbage\n%%% CR CR\n");
    expect(status).toBe(0); // garbage lines are per-line problems, not fatal
    expect(stdout).toContain("line");
    expect(stderr).toBe("");
  });

  it("does not claim COMPLETE when alerts were dropped", () => {
    // Plan section 8 priority: INVALID > GAPS > AMBIGUOUS > COMPLETE —
    // dropped alerts mean not COMPLETE. Two malformed lines must not produce
    // "Dropped: 2 ... Status: COMPLETE" on one line.
    const { status, stdout } = run(["-"], "garbage one\n%%% garbage two\nCR 1.00 2.00\n");
    expect(status).toBe(0);
    expect(stdout).toContain("Dropped: 2");
    expect(stdout).not.toContain("COMPLETE");
    expect(stdout).toContain("INVALID");
  });
});

describe("cli - duplicates in the report", () => {
  it("counts removed exact duplicates, lists duplicate-of lines, and flags DUPLICATES", () => {
    // Two alerts identical except the duplicated line: a2 is dropped as an
    // exact duplicate of a1.
    const input = "CR 100.00 200.00 ref=R1\nCR 100.00 200.00 ref=R1\n";
    const { status, stdout, stderr } = run(["-"], input);
    expect(status).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain("Duplicates removed: 1");
    expect(stdout).toContain("duplicate of a1");
    expect(stdout).toContain("(DUPLICATES)");
  });

  it("keeps possible duplicates in the timeline and flags POSSIBLE_DUPLICATE with both lines", () => {
    // Identical, no ref, no ts: both kept, flagged, never dropped.
    const input = "CR 100.00 200.00\nCR 100.00 200.00\n";
    const { status, stdout } = run(["-"], input);
    expect(status).toBe(0);
    expect(stdout).toContain("Duplicates removed: 0");
    expect(stdout).toContain("POSSIBLE_DUPLICATE");
    expect(stdout).toContain("line 1");
    expect(stdout).toContain("line 2");
    // Both alerts still appear in the rebuilt timeline (never silently drop).
    expect(stdout).toContain("a1");
    expect(stdout).toContain("a2");
  });

  it("shows no duplicate flags for a clean run", () => {
    const input = "CR 100.00 200.00\nDR 50.00 150.00\n";
    const { status, stdout } = run(["-"], input);
    expect(status).toBe(0);
    expect(stdout).toContain("Duplicates removed: 0");
    expect(stdout).not.toContain("DUPLICATES");
    expect(stdout).not.toContain("POSSIBLE_DUPLICATE");
  });
});

describe("cli - overdraft flag", () => {
  it("keeps overdrafting alerts with --allow-overdraft", () => {
    const input = "CR 100.00 50.00\n"; // before would be -50.00
    const withFlag = run(["--allow-overdraft", "-"], input);
    expect(withFlag.status).toBe(0);
    expect(withFlag.stdout).toContain("COMPLETE"); // single edge always chains

    const withoutFlag = run(["-"], input);
    expect(withoutFlag.status).toBe(0);
    expect(withoutFlag.stdout).toContain("NEGATIVE_BALANCE");
    expect(withoutFlag.stdout).toContain("line 1");
  });
});
