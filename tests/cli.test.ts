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
    // The 100k-edge performance test prints a 100k-line timeline (~6 MB);
    // the default 1 MB buffer would SIGTERM the child mid-report.
    maxBuffer: 32 * 1024 * 1024,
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

describe("cli - ambiguity reporting (issue #12)", () => {
  const AMBIGUOUS_DEMO = fileURLToPath(new URL("../demo/ambiguous-alerts.txt", import.meta.url));

  it("flags AMBIGUOUS for the demo ambiguous file with the divergence shown", () => {
    const { status, stdout } = run([AMBIGUOUS_DEMO]);
    expect(status).toBe(0);
    expect(stdout).toContain("Status: AMBIGUOUS");
    expect(stdout).toMatch(/valid orderings fit this data/);
    expect(stdout).toMatch(/First divergence: position \d+/);
    expect(stdout).toContain("NOT proven");
  });

  it("flags AMBIGUOUS for the two-valid-orderings input and shows the divergence", () => {
    // Two CR alerts share balances 100.00 -> 600.00; either can go first.
    // Distinct refs keep dedupe from flagging them as possible duplicates.
    const input = [
      "CR 500.00 600.00 ref=UP1",
      "DR 500.00 100.00 ref=DOWN",
      "CR 500.00 600.00 ref=UP2",
      "",
    ].join("\n");
    const { status, stdout, stderr } = run(["-"], input);
    expect(status).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain("Status: AMBIGUOUS");
    expect(stdout).toContain("AMBIGUOUS");
    // The divergence note names the first position and both alerts.
    expect(stdout).toMatch(/position 1\b/s);
    expect(stdout).toMatch(/a1 vs a3/s); // the two CR alerts are the alternatives
    // A full timeline is still shown (one of the valid orderings).
    expect(stdout).toContain("Rebuilt timeline");
    // And it says the pick is not proven.
    expect(stdout).toMatch(/not proven|not PROVEN|not proven by the data/is);
  });

  it("shows GAPS and AMBIGUOUS together with GAPS as the headline", () => {
    // Two account groups: an ambiguous untagged pair, plus a gappy acct=1111
    // group (a break in the chain). The headline must be GAPS; AMBIGUOUS
    // must still be shown for the group where it was found.
    const input = [
      "CR 500.00 600.00", // untagged group: two valid orderings
      "DR 500.00 100.00",
      "CR 500.00 600.00",
      "CR 10.00 100.50 acct=1111", // acct group: 100.50 -> 110.50 -> 120.50
      "CR 10.00 120.50 acct=1111", // disconnected from the first: GAPS
      "",
    ].join("\n");
    const { status, stdout } = run(["-"], input);
    expect(status).toBe(0);
    expect(stdout).toMatch(/Status: GAPS/); // headline priority
    expect(stdout).toContain("AMBIGUOUS"); // second flag still shown
    // Both groups' diagnoses appear in the report: the gappy acct group now
    // reports segments + a GAP line (issue #6 gap filling), not "Group N".
    expect(stdout).toContain("Timeline 1");
    expect(stdout).toContain("Segments 2");
    expect(stdout).toContain("GAP: missing alerts, net CR 10.00 (100.50 -> 110.50)");
  });

  it("does not flag AMBIGUOUS for the unique demo file", () => {
    const { status, stdout } = run([DEMO]);
    expect(status).toBe(0);
    expect(stdout).toContain("Status: COMPLETE");
    expect(stdout).not.toContain("AMBIGUOUS");
  });

  it("flags TIMESTAMP_CONFLICT when the ts order contradicts the balance chain (issue #13)", () => {
    // Chain 100 -> 200 -> 300 -> 150; ts claims a3 (11:00) before a1 (12:00).
    const input = [
      "CR 100.00 200.00 ts=2026-11-03T12:00:00Z",
      "CR 100.00 300.00 ts=2026-11-03T13:00:00Z",
      "DR 150.00 150.00 ts=2026-11-03T11:00:00Z",
      "",
    ].join("\n");
    const { status, stdout, stderr } = run(["-"], input);
    expect(status).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain("Status: COMPLETE (TIMESTAMP_CONFLICT)");
    // Both orderings are shown, neither silently preferred.
    expect(stdout).toContain("Balance-chain order");
    expect(stdout).toContain("Timestamp order");
    expect(stdout).toContain("neither is chosen");
  });

  it("flags UNTAGGED_ACCOUNTS for a run mixing tagged and untagged alerts (issue #13)", () => {
    const input = "CR 100.00 200.00 acct=1111\nCR 50.00 250.00\n";
    const { status, stdout, stderr } = run(["-"], input);
    expect(status).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain("Status: COMPLETE (UNTAGGED_ACCOUNTS)");
    // The untagged group's note appears under its own timeline block.
    expect(stdout).toContain("this group has no acct tag");
    // The groups stay separate.
    expect(stdout).toContain("Timeline 1");
    expect(stdout).toContain("Timeline 2");
  });

  it("says counting was skipped for a group over 5,000 edges", () => {
    // 6,001-edge unique chain — valid but above the counting cap. Alert i
    // moves balance (i+1) -> (i+2) in naira; the chain starts at 1.00.
    const lines: string[] = [];
    for (let i = 0; i <= 6_000; i++) {
      lines.push(`CR 1.00 ${(i + 2).toFixed(2)}`);
    }
    const input = lines.join("\n") + "\n";
    const { status, stdout } = run(["-"], input);
    expect(status).toBe(0);
    expect(stdout).toContain("COMPLETE"); // trail exists
    expect(stdout).toMatch(/6,001 alert|skipped|too many alerts?/is);
  }, 120_000);

  it("flushes piped output past 64 KiB — the last line survives (process.exit truncation)", () => {
    // process.exit() used to fire before stdout drained: when stdout is a
    // real pipe, output past the 64 KiB pipe buffer was truncated. The
    // 6,001-line chain prints ~330 KB; the LAST line of the report (the
    // "ambiguity check skipped" note) is exactly what used to vanish, so it
    // is the assertion. spawnSync pipes stdout, so this is a real pipe.
    const lines: string[] = [];
    for (let i = 0; i <= 6_000; i++) {
      lines.push(`CR 1.00 ${(i + 2).toFixed(2)}`);
    }
    const { status, stdout } = run(["-"], lines.join("\n") + "\n");
    expect(status).toBe(0);
    // NOT truncated to the pipe buffer: the full report came through.
    expect(Buffer.byteLength(stdout, "utf8")).toBeGreaterThan(65_536);
    expect(stdout.trimEnd().split("\n").at(-1)).toBe(
      "  Note: ambiguity check skipped — too many alerts (6,001 > 5,000); order not counted.",
    );
  }, 120_000);

  it("reconstructs 100,000 edges in seconds and skips counting above the cap", () => {
    // Acceptance criterion: a 100,000-edge input must not degrade to
    // minutes. The chain is unique, so reconstruction is O(E); counting is
    // skipped (100k > 5,000) — the report says so instead of hanging.
    const lines: string[] = [];
    for (let i = 0; i < 100_000; i++) {
      lines.push(`CR 1.00 ${(i + 2).toFixed(2)}`);
    }
    const input = lines.join("\n") + "\n";
    const t0 = performance.now();
    const { status, stdout } = run(["-"], input);
    const ms = performance.now() - t0;
    expect(status).toBe(0);
    expect(stdout).toContain("COMPLETE");
    expect(stdout).toMatch(/skipped|too many alerts?/i);
    expect(ms).toBeLessThan(30_000); // a few seconds, not minutes
  }, 60_000);

  it("does not truncate piped output at 64 KiB — the closing notes survive a real pipe", () => {
    // Regression: main() used to call process.exit(), which does not wait
    // for stdout to drain. A Linux pipe buffer is 64 KiB, so in CI and
    // `shred f | less` the report was cut off mid-timeline and the closing
    // notes (e.g. "ambiguity check skipped") never printed. The fix sets
    // process.exitCode instead and lets stdout flush before exit. run()
    // spawns the CLI as a real subprocess with pipe stdio, so this asserts
    // the full report (>64 KiB) arrives through a real pipe.
    const lines: string[] = [];
    for (let i = 0; i <= 6_000; i++) {
      lines.push(`CR 1.00 ${(i + 2).toFixed(2)}`);
    }
    const { status, stdout, stderr } = run(["-"], lines.join("\n") + "\n");
    expect(status).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain("COMPLETE"); // trail exists
    // Far past one pipe buffer: a truncated run would lose this much.
    expect(stdout.length).toBeGreaterThan(65_536);
    // The note printed AFTER the ~6,000-line timeline is the tail of the
    // report — exactly what process.exit() used to drop.
    expect(stdout).toContain("Note: ambiguity check skipped");
    expect(stdout.trimEnd()).toMatch(
      /Note: ambiguity check skipped — too many alerts \(6,001 > 5,000\); order not counted\.$/,
    );
  }, 120_000);
});
