import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// README guard (issue #28, plan section 10 "fresh clone, run every README
// command"): the "See it work" / "Use it on your alerts" commands are a
// contract. Every command in them is run here as a real subprocess and its
// exit code must match what the README promises. If the CLI drifts from the
// README (or the README drifts from the CLI), this file fails instead of a
// judge finding out on demo day.
//
// How it works: the fenced ```sh blocks under "## See it work" and
// "## Use it on your alerts" are extracted from README.md and every
// `npx tsx src/cli.ts` command line in them is run. The demo file is
// substituted for "alerts.txt" so the commands are runnable; expected exit
// codes live in the EXPECTED table below (keyed by a stable substring of the
// command). A command with no entry must not be in the README — add it to
// the table with its real, currently-true contract.
const README = fileURLToPath(new URL("../README.md", import.meta.url));
const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const DEMO = fileURLToPath(new URL("../demo/sample-alerts.txt", import.meta.url));

/** Split a command line into tokens, honouring single/double quotes. */
function tokenize(line: string): string[] {
  const tokens: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) tokens.push(m[1] ?? m[2] ?? m[3]!);
  return tokens;
}

/** Extract every cli.ts command line from the guarded README sections. */
function quickStartCommands(): string[] {
  const md = readFileSync(README, "utf8");
  const sections = md.match(/## (See it work|Use it on your alerts)[\s\S]*?(?=\r?\n## )/g);
  if (sections === null) throw new Error("README has no guarded command sections");
  return sections
    .join("\n")
    .split(/\r?\n/)
    .map((l) => l.replace(/\s#.*$/, "").trim()) // strip trailing `# comment`
    .filter((l) => l.includes("src/cli.ts") && !l.startsWith("#"));
}

/**
 * Expected exit codes, keyed by a stable substring of the command.
 * Complete input, so 0 means "ran and status COMPLETE".
 */
const EXPECTED: ReadonlyArray<{ match: RegExp; status: number }> = [
  { match: /demo\/sample-alerts\.txt/, status: 0 },
  { match: /-\s*</, status: 0 }, // `cli.ts - < file` — plain stdin, no flags
  // Profile-format commands: verified exit 0 on the ExampleBank sample
  // (#36 × #32 merge).
  { match: /--profile/, status: 0 },
  // --json/--strict on the demo file (issue #7): the demo is COMPLETE, so
  // --json prints a report (exit 0) and --strict exits 0 too.
  { match: /--json/, status: 0 },
  { match: /--strict/, status: 0 },
];

// A V8 stack trace has lines like "    at foo (file.ts:1:2)".
const STACK_TRACE_RE = /^\s+at .*/m;

describe("readme quick-start contract", () => {
  it("guarded README fences actually contain cli.ts commands to check", () => {
    const cmds = quickStartCommands();
    expect(cmds.length).toBeGreaterThanOrEqual(1);
  });

  it("every guarded README command runs as documented", () => {
    const cmds = quickStartCommands();
    expect(cmds.length).toBeGreaterThanOrEqual(1);
    for (const cmd of cmds) {
      // Tokenise first, then rewrite into something runnable: drop the
      // npx/tsx wrapper and the script path, swap the placeholder file
      // tokens for the real demo file (absolute, quote-safe), and turn
      // "< file" into stdin.
      const raw = tokenize(cmd).filter((t) => t !== "npx" && t !== "tsx" && t !== "src/cli.ts");
      const argv: string[] = [];
      let stdin: string | undefined;
      for (let i = 0; i < raw.length; i++) {
        const t = raw[i]!;
        if (t === "<") {
          const f = raw[++i] === "alerts.txt" ? DEMO : raw[++i]!;
          stdin = readFileSync(f, "utf8");
        } else if (t === "alerts.txt" || t === "demo/sample-alerts.txt") {
          argv.push(DEMO);
        } else {
          argv.push(t);
        }
      }

      const res = spawnSync(process.execPath, ["--import", "tsx", CLI, ...argv], {
        encoding: "utf8",
        input: stdin,
        timeout: 60_000,
        windowsHide: true,
      });
      const status = res.status ?? -1;

      const expected = EXPECTED.find((e) => e.match.test(cmd));
      expect(expected, `no documented exit code for README command: ${cmd}`).toBeDefined();
      expect(status, `README command failed: ${cmd}\nargv: ${JSON.stringify(argv)}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`).toBe(
        expected!.status,
      );
      expect(res.stderr, `stack trace for README command: ${cmd}`).not.toMatch(STACK_TRACE_RE);
    }
  });

  it("README does not document a test count that can drift", () => {
    const md = readFileSync(README, "utf8");
    // A hard-coded count ("runs 120 of them") goes stale the moment the next
    // test lands. The claim must reference the suite, not a number.
    expect(md).not.toMatch(/runs \d+ of them/);
  });

  it("before/after output block matches actual CLI output on the demo file", () => {
    // The demo output fence is unchanged in the rewrite — still byte-checked.
    const md = readFileSync(README, "utf8");
    // The block fenced after "Output (...)" must be exactly what the CLI
    // prints for the demo file today — report wording changes (e.g. #6/#23)
    // must update the README or this fails. `npm run demo` is the multi-file
    // demo runner (issue #23), so the fence is checked against the CLI
    // command the README itself documents.
    const section = md.match(/Output \(([^)]*)\):\r?\n\r?\n```\r?\n([\s\S]*?)```/);
    if (section === null) throw new Error("README has no 'Output (...)' fence");
    const demo = spawnSync(process.execPath, ["--import", "tsx", CLI, DEMO], {
      encoding: "utf8",
      timeout: 60_000,
      windowsHide: true,
    });
    expect(demo.status).toBe(0);
    const actual = (demo.stdout ?? "").split(/\r?\n/).join("\n").trim();
    expect(actual).toBe(section[2]!.replace(/\r/g, "").trim());
  });
});
