import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Issue #23: the demo/ samples must reproduce the four statuses. GAPS
// segments still need #6 (gap filling); AMBIGUOUS counting is live since #12.
// The demo never fakes a status (plan rule 5).
const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const DEMO_RUNNER = fileURLToPath(new URL("../src/demo.ts", import.meta.url));

const demoFile = (name: string) =>
  fileURLToPath(new URL(`../demo/${name}`, import.meta.url));

function runCli(args: string[]): { status: number; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, ["--import", "tsx", CLI, ...args], {
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true,
  });
  return { status: res.status ?? -1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

function runDemoRunner(): { status: number; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, ["--import", "tsx", DEMO_RUNNER], {
    encoding: "utf8",
    timeout: 120_000,
    windowsHide: true,
  });
  return { status: res.status ?? -1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

describe("demo files - one per status (issue #23)", () => {
  it("COMPLETE: sample-alerts.txt reconstructs the shuffled history exactly", () => {
    const { status, stdout, stderr } = runCli([demoFile("sample-alerts.txt")]);
    expect(status).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain("Status: COMPLETE");
    expect(stdout).toContain("Alerts read: 12");
  });

  it("GAPS: gaps-alerts.txt flags GAPS as the headline (segments still need #6)", () => {
    const { status, stdout } = runCli([demoFile("gaps-alerts.txt")]);
    expect(status).toBe(0);
    // The degrees prove no single trail exists, and the headline now says
    // GAPS (issue #12 wires the status aggregation). #6 replaces the
    // diagnosis line with segments + a "GAP: net ..." line + ORDER_UNKNOWN.
    expect(stdout).toContain("Status: GAPS");
    expect(stdout).toContain("do not chain into one continuous history");
    // No segment report exists yet (that is #6's gap filling, not #12).
    expect(stdout).not.toContain("GAP:");
  });

  it("AMBIGUOUS: ambiguous-alerts.txt is flagged AMBIGUOUS, never picked silently (#12)", () => {
    const { status, stdout } = runCli([demoFile("ambiguous-alerts.txt")]);
    expect(status).toBe(0);
    // #12 landed: the bounded ordering counter finds all valid orderings of
    // this two-loop circuit and flags AMBIGUOUS instead of picking silently.
    expect(stdout).toContain("Status: AMBIGUOUS");
    expect(stdout).toMatch(/valid orderings fit this data/);
    expect(stdout).toMatch(/First divergence: position \d+/);
    expect(stdout).toContain("NOT proven"); // no ts/day in the file
    expect(stdout).toContain("START_UNKNOWN"); // the circuit flag stays
    // Distinct refs keep all four twins; every alert must reach the timeline.
    for (const id of ["a1", "a2", "a3", "a4"]) {
      expect(stdout).toContain(id);
    }
  });

  it("INVALID: invalid-alerts.txt lists each bad line with its line number and still reports the remainder", () => {
    const { status, stdout } = runCli([demoFile("invalid-alerts.txt")]);
    expect(status).toBe(0); // parse errors on individual lines never stop the run
    expect(stdout).toContain("line 13"); // 3 decimals -> TOO_MANY_DECIMALS
    expect(stdout).toContain("line 14"); // non-numeric amount -> STRAY_CHARS
    expect(stdout).toContain("line 15"); // impossible ts -> BAD_TS
    // The two good alerts still chain and are reported. (The INVALID headline
    // itself is #6's status aggregation; today the remainder reads COMPLETE.)
    expect(stdout).toContain("1,000.00");
    expect(stdout).toContain("750.00");
  });

  it("npm run demo prints one banner + one report (with a Status headline) per file", () => {
    const { status, stdout, stderr } = runDemoRunner();
    expect(status).toBe(0);
    expect(stderr).toBe("");
    for (const f of [
      "sample-alerts.txt",
      "gaps-alerts.txt",
      "ambiguous-alerts.txt",
      "invalid-alerts.txt",
    ]) {
      expect(stdout).toContain(`=== demo/${f}`);
    }
    // Each of the four reports carries a Status headline, in a stable order.
    const statuses = stdout.match(/Status: \w+(?: \([^)]*\))?/g) ?? [];
    expect(statuses.length).toBe(4);
    expect(statuses[0]).toContain("COMPLETE");
  });
});
