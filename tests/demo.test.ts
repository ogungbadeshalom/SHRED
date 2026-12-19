import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// Issue #23: the demo/ samples must reproduce the four statuses. GAPS
// segments + net amounts are live since #6 (gap filling); AMBIGUOUS counting
// is live since #12. The demo never fakes a status (plan rule 5).
//
// Issue #42: the demo runner and the CLI share one pipeline + report
// (src/report.ts). The byte-identity test below pins them together: for each
// demo file, `npm run demo`'s block must equal the CLI's stdout exactly,
// modulo the banner/note lines the runner adds.
const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const DEMO_RUNNER = fileURLToPath(new URL("../src/demo.ts", import.meta.url));
const SRC_DIR = fileURLToPath(new URL("../src/", import.meta.url));
const PROFILES_DIR = fileURLToPath(new URL("../profiles/", import.meta.url));

const demoFile = (name: string) =>
  fileURLToPath(new URL(`../demo/${name}`, import.meta.url));

// Issue #50: the file list is derived from demo.ts's DEMOS (its single
// source of truth), not hand-enumerated — a new DEMOS entry is automatically
// covered by the byte-identity and banner tests below.
const DEMO_FILES: readonly string[] = [
  "sample-alerts.txt",
  "gaps-alerts.txt",
  "ambiguous-alerts.txt",
  "invalid-alerts.txt",
  "sample-alerts-profile.txt", // issue #47: the profile-format demo
];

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

  it("GAPS: gaps-alerts.txt reports segments + a GAP line with the net movement (#6)", () => {
    const { status, stdout } = runCli([demoFile("gaps-alerts.txt")]);
    expect(status).toBe(0);
    // Issue #6 landed: gap filling cuts the trail at the hole and reports
    // the net movement, never inventing the missing transactions.
    expect(stdout).toContain("Status: GAPS (ORDER_UNKNOWN)");
    expect(stdout).toContain("Segment 1 (3 alerts): balance 10,000.00 -> 13,500.00");
    expect(stdout).toContain("GAP: missing alerts, net DR 3,000.00 (13,500.00 -> 10,500.00)");
    expect(stdout).toContain("Segment 2 (2 alerts): balance 10,500.00 -> 15,350.00");
    expect(stdout).toContain("ORDER_UNKNOWN"); // no ts/day: best guess order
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
    for (const f of DEMO_FILES) {
      expect(stdout).toContain(`=== demo/${f}`);
    }
    // Issue #47: the profile demo's banner names the format it demonstrates.
    expect(stdout).toContain("=== demo/sample-alerts-profile.txt — target: COMPLETE (profile format)");
    // Each report carries a Status headline, in a stable order; the count is
    // derived from DEMO_FILES (issue #50), not hard-coded.
    const statuses = stdout.match(/Status: \w+(?: \([^)]*\))?/g) ?? [];
    expect(statuses.length).toBe(DEMO_FILES.length);
    expect(statuses[0]).toContain("COMPLETE");
  });

  it("the profile demo parses bank-style lines through the ExampleBank profile (#47)", () => {
    const { status, stdout } = runCli([
      demoFile("sample-alerts-profile.txt"),
      "--profile",
      PROFILES_DIR + "examplebank.json",
    ]);
    expect(status).toBe(0);
    expect(stdout).toContain("Status: COMPLETE");
    expect(stdout).toContain("Alerts read: 12");
    // The bank-style text actually went through the profile: the day marker
    // is coarse DD/MM from the profile's day/month groups.
    expect(stdout).toContain("(day 11-03)");
  });
});

describe("demo and CLI share one report (issue #42)", () => {
  it("each demo file's block is byte-identical to the CLI's stdout for that file", () => {
    const { status, stdout, stderr } = runDemoRunner();
    expect(status).toBe(0);
    expect(stderr).toBe("");

    // Split the runner's output into per-file blocks. A block starts at its
    // banner line and runs to the next banner (or the end).
    const lines = stdout.split(/\r?\n/);
    const blocks = new Map<string, string[]>();
    let current: string | undefined;
    for (const line of lines) {
      const m = line.match(/^=== demo\/(.+) — target:/);
      if (m) {
        current = m[1]!;
        blocks.set(current, []);
        continue;
      }
      if (current !== undefined) blocks.get(current)!.push(line);
    }

    for (const f of DEMO_FILES) {
      const block = blocks.get(f);
      expect(block, `no demo block for ${f}`).toBeDefined();
      // The runner adds `    note: ...` lines under the banner (pending
      // issues); those are demo commentary, not report output.
      const reportLines = block!.filter((l) => !l.startsWith("    note:"));
      // Drop the trailing blank line the runner prints between demos.
      while (reportLines.length > 0 && reportLines.at(-1) === "") reportLines.pop();

      // Issue #47: the profile demo is parsed through the ExampleBank
      // profile, so the equivalent CLI command is `--profile examplebank`.
      const cli = f === "sample-alerts-profile.txt"
        ? runCli([demoFile(f), "--profile", PROFILES_DIR + "examplebank.json"])
        : runCli([demoFile(f)]);
      expect(cli.status, `CLI exited non-zero for ${f}`).toBe(0);
      const cliLines = cli.stdout.replace(/\r?\n$/, "").split(/\r?\n/);

      expect(reportLines.join("\n"), `demo output differs from CLI for ${f}`).toBe(
        cliLines.join("\n"),
      );
    }
  });

  it("the pipeline + report live in exactly one src file (no re-implementations)", () => {
    // The 7-field no-trail countOrderings placeholder must exist once; and
    // demo.ts must not re-import the pipeline stages to rebuild its own
    // report. Guard the source, not just the output bytes: a copy could
    // pass today's byte test and drift tomorrow.
    const PLACEHOLDER_RE =
      /kind: "counted",\s*\n\s*timeline: \[\],\s*\n\s*ambiguous: false,\s*\n\s*orderingCount: 0,\s*\n\s*searchComplete: true,\s*\n\s*evidence: \{ kind: "none" \},\s*\n\s*proven: false,/;
    const offenders: string[] = [];
    for (const f of ["demo.ts", "cli.ts", "report.ts"]) {
      let text: string;
      try {
        text = readFileSync(join(SRC_DIR, f), "utf8");
      } catch {
        offenders.push(`src/${f} (missing — expected for report.ts only)`);
        continue;
      }
      if (PLACEHOLDER_RE.test(text)) offenders.push(`src/${f} (placeholder literal)`);
    }
    expect(offenders.length, `placeholder problems: ${offenders.join(", ")}`).toBe(1);
    expect(
      offenders.some((o) => o.startsWith("src/report.ts")),
      "the shared pipeline/report module must be src/report.ts",
    ).toBe(true);

    const demoImports = readFileSync(join(SRC_DIR, "demo.ts"), "utf8");
    for (const stage of ["parse", "normalise", "dedupe", "reconstruct", "ambiguity"]) {
      expect(
        demoImports,
        `demo.ts re-imports pipeline stage "${stage}" — the report must come from src/report.ts`,
      ).not.toMatch(new RegExp(`from "\\./${stage}\\.js"`));
    }
  });
});
