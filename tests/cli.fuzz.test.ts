// Property test D (issue #7, plan section 9): fuzz the full CLI path with
// arbitrary strings — the CLI must never throw, never print a stack trace,
// and always exit 0, 1 or 2 with a parseable report or a clear message.
//
// Runs in-process via runCliMain (no subprocess per case): the fast-check
// runner calls cli.ts's exported entry point directly. The subprocess-level
// crash discipline (exit codes, no stack traces) is covered by the named
// tests in cli.test.ts / cli.json.test.ts; here we assert the contract the
// entry point itself guarantees.
//
// Fixed seed + limited runs keeps the suite deterministic (plan rule 4).
import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { runCliMain } from "../src/cli.js";
import { MAX_LINES } from "../src/parse.js";

// A V8 stack trace has lines like "    at foo (file.ts:1:2)".
const STACK_TRACE_RE = /^\s+at .*/m;

describe("cli - property D (fuzz the full CLI path)", () => {
  it("arbitrary text through the text CLI never throws; exit is 0/1/2 with clean output", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 2_000 }), (text) => {
        const r = runCliMain([text], { stdin: undefined });
        expect([0, 1, 2]).toContain(r.exitCode);
        expect(r.stderr).not.toMatch(STACK_TRACE_RE);
        if (r.exitCode === 2) {
          expect(r.stderr.length).toBeGreaterThan(0);
        } else {
          expect(r.stdout).toContain("Shred report");
        }
      }),
      { seed: 0xD1CE, numRuns: 300 },
    );
  });

  it("arbitrary text through --json is always a parseable report or a clean exit-2 message", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 2_000 }), (text) => {
        const r = runCliMain(["--json", text], { stdin: undefined });
        expect([0, 1, 2]).toContain(r.exitCode);
        expect(r.stderr).not.toMatch(STACK_TRACE_RE);
        if (r.exitCode === 2) {
          expect(r.stderr.length).toBeGreaterThan(0);
        } else {
          // exit 0/1 => stdout MUST be one parseable JSON value with the
          // core fields present and well-typed.
          const report = JSON.parse(r.stdout) as Record<string, unknown>;
          expect(["COMPLETE", "GAPS", "AMBIGUOUS", "INVALID"]).toContain(report.status);
          expect(typeof report.alertsRead).toBe("number");
        }
      }),
      { seed: 0xD1CE + 1, numRuns: 300 },
    );
  });

  it("arbitrary lines joined into one input produce a bounded, valid run (no hang, no crash)", () => {
    const lineArb = fc.array(fc.string({ maxLength: 120 }), { maxLength: 50 });
    fc.assert(
      fc.property(lineArb, (lines) => {
        const text = lines.join("\n");
        const r = runCliMain(["-"], { stdin: text });
        expect([0, 1, 2]).toContain(r.exitCode);
        expect(r.stderr).not.toMatch(STACK_TRACE_RE);
      }),
      { seed: 0xD1CE + 2, numRuns: 200 },
    );
  });

  it("every status the run computes maps to the documented exit code with --strict", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 500 }), (text) => {
        const lenient = runCliMain([text], { stdin: undefined });
        const strict = runCliMain(["--strict", text], { stdin: undefined });
        // Without --strict the exit is 0 (ran) or 2 (bad usage/unreadable).
        expect([0, 2]).toContain(lenient.exitCode);
        if (lenient.exitCode === 2) {
          expect(strict.exitCode).toBe(2); // bad usage is fatal either way
        } else {
          const report = JSON.parse(runCliMain(["--json", text], { stdin: undefined }).stdout) as {
            status: string;
          };
          expect(strict.exitCode).toBe(report.status === "COMPLETE" ? 0 : 1);
        }
      }),
      { seed: 0xD1CE + 3, numRuns: 150 },
    );
  });

  it("an over-cap line count is rejected with exit 2, never a crash or a hang", () => {
    // Slightly above MAX_LINES: the parser must return the TOO_MANY_LINES
    // problem and the CLI must turn it into a clean exit-2 (no report).
    const lines: string[] = [];
    for (let i = 0; i < MAX_LINES + 1; i++) lines.push("CR 1.00 2.00");
    const r = runCliMain(["-"], { stdin: lines.join("\n") + "\n" });
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toContain("cap");
    expect(r.stderr).not.toMatch(STACK_TRACE_RE);
  }, 60_000);
});
