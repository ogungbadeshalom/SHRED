// cli.ts — the `shred` command-line entry point (plan sections 5.7, 8).
//
// Discipline (plan rule 5): bad usage or unreadable input exits 2 with a
// clear message on stderr; per-line problems are listed with line numbers
// and never stop the run; NO stack trace is ever printed for bad input.
// Exit codes (issue #7): 0 any final status; 1 when --strict and the final
// status is not COMPLETE; 2 bad usage, unreadable input, or an input-level
// rejection (over-cap line count).
//
// --json (issue #7): the same report machine-readable. ALL money is emitted
// as JSON strings — kobo plus a formatted naira string — because bigint
// cannot survive JSON.stringify (plan rule 3). The pipeline, the text
// report and the JSON report all live in report.ts (issues #42 and #6),
// shared with the demo runner; this file owns argument parsing, input
// reading and the exit-code discipline.
//
// runCliMain is the in-process entry point the property tests drive; main()
// is a thin subprocess wrapper around it. Neither throws on bad input, and
// neither prints a stack trace.

import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadProfile, type Profile } from "./profile.js";
import { runPipeline, buildJsonReport } from "./report.js";

const USAGE = `usage: shred <file|-> [--profile p.json] [--year YYYY] [--json] [--strict] [--allow-overdraft]

  file       alerts, one per line: plain format ("CR 25000.00 61240.50")
             by default, or the format of --profile's JSON regex profile
  -          read alerts from stdin
  --profile <file>
             parse bank-style text alerts with a JSON regex profile
             (see profiles/examplebank.json)
  --year <YYYY>
             resolve day/month dates without a year (e.g. 03/11) to this
             year; without it, such dates stay coarse day-of-year keys
  --json     print the same report machine-readable; all money is JSON
             strings (kobo, plus formatted naira) — never JSON numbers
  --strict   exit 1 unless the final status is COMPLETE (0 otherwise);
             without it, any processed run exits 0
  --allow-overdraft
             keep alerts whose derived balance before is negative

example: shred demo/sample-alerts.txt
         shred alerts.txt --profile profiles/examplebank.json --year 2026
         shred alerts.txt --json --strict`;

/** Result of argument parsing; usageError means exit 2. */
type Args =
  | {
      ok: true;
      file: string;
      allowOverdraft: boolean;
      json: boolean;
      strict: boolean;
      profileFile?: string;
      year?: number;
    }
  | { ok: false; message: string };

function parseArgs(argv: readonly string[]): Args {
  let file: string | undefined;
  let allowOverdraft = false;
  let json = false;
  let strict = false;
  let profileFile: string | undefined;
  let year: number | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--allow-overdraft") {
      allowOverdraft = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--strict") {
      strict = true;
    } else if (arg === "--profile") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        return { ok: false, message: "--profile requires a file path" };
      }
      profileFile = value;
      i++;
    } else if (arg === "--year") {
      const value = argv[i + 1];
      if (value === undefined || !/^\d{4}$/.test(value)) {
        return { ok: false, message: "--year requires a 4-digit year, e.g. --year 2026" };
      }
      year = Number.parseInt(value, 10);
      i++;
    } else if (arg.startsWith("--")) {
      return { ok: false, message: `unknown option "${arg}"` };
    } else if (file === undefined) {
      file = arg;
    } else {
      return { ok: false, message: `unexpected extra argument "${arg}"` };
    }
  }
  if (file === undefined) {
    return { ok: false, message: "no input file given (- reads stdin)" };
  }
  const parsed: Extract<Args, { ok: true }> = { ok: true, file, allowOverdraft, json, strict };
  if (profileFile !== undefined) parsed.profileFile = profileFile;
  if (year !== undefined) parsed.year = year;
  return parsed;
}

/** Where stdin comes from: real fd 0 in the subprocess, a string in tests. */
export type CliRunOptions = { stdin?: string | undefined };

/** Read the input file, or stdin for "-". Returns the error message on failure. */
function readInput(
  file: string,
  options: CliRunOptions,
): { ok: true; text: string } | { ok: false; message: string } {
  if (file === "-") {
    if (options.stdin !== undefined) return { ok: true, text: options.stdin };
    try {
      return { ok: true, text: readFileSync(0, "utf8") };
    } catch {
      return { ok: false, message: "cannot read stdin" };
    }
  }
  try {
    return { ok: true, text: readFileSync(file, "utf8") };
  } catch (e) {
    const detail = e instanceof Error && e.message !== "" ? e.message : "unknown reason";
    return { ok: false, message: `cannot read "${file}": ${detail}` };
  }
}

/** Read the profile file. Returns the typed error message on failure. */
function readProfile(file: string): { ok: true; profile: Profile } | { ok: false; message: string } {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    const detail = e instanceof Error && e.message !== "" ? e.message : "unknown reason";
    return { ok: false, message: `cannot read profile "${file}": ${detail}` };
  }
  const loaded = loadProfile(text);
  if (!loaded.ok) return { ok: false, message: `profile "${file}": ${loaded.message}` };
  return { ok: true, profile: loaded.profile };
}

/** A short error and exit 2. Never a stack trace. */
function usageFail(message: string): { exitCode: number; stdout: string; stderr: string } {
  return { exitCode: 2, stdout: "", stderr: `shred: ${message}\n${USAGE}\n` };
}

/** Run the whole pipeline for already-parsed args. Never throws. */
function runCli(argv: readonly string[], options: CliRunOptions): {
  exitCode: number;
  stdout: string;
  stderr: string;
} {
  const args = parseArgs(argv);
  if (!args.ok) return usageFail(args.message);

  let profile: Profile | undefined;
  if (args.profileFile !== undefined) {
    const loaded = readProfile(args.profileFile);
    if (!loaded.ok) return usageFail(loaded.message);
    profile = loaded.profile;
  }

  const input = readInput(args.file, options);
  if (!input.ok) return usageFail(input.message);

  // Input-level problems (line 0 — e.g. the over-cap line count) are not
  // per-line noise: the run as a whole did not happen, so there is no
  // report at all — clear message, exit 2 (plan section 9: 200,001 lines
  // rejected with a clear message). runPipeline still composes a report
  // listing the rejection; the CLI must not print it as a normal run.
  const run = runPipeline(input.text, {
    profile,
    allowOverdraft: args.allowOverdraft,
    year: args.year,
  });
  if (run.inputProblem !== undefined) return usageFail(run.inputProblem.message);

  const stdout = args.json
    ? buildJsonReport(run.data, run.status, run.flags, run.warnings)
    : run.report;

  // Exit codes (issue #7): 0 any status; 1 not COMPLETE under --strict;
  // 2 handled above via usageFail.
  const exitCode = args.strict && run.status !== "COMPLETE" ? 1 : 0;
  return { exitCode, stdout, stderr: "" };
}

/**
 * In-process CLI entry point: the same contract as the subprocess, minus
 * process.exit. Returns stdout/stderr as strings and never throws — the
 * property tests (plan section 9, test D) drive this directly.
 */
export function runCliMain(
  argv: readonly string[],
  options: CliRunOptions = {},
): { exitCode: number; stdout: string; stderr: string } {
  try {
    return runCli(argv, options);
  } catch (e) {
    // Last-resort net: the CLI must never throw, never print a stack trace.
    const message = e instanceof Error && e.message !== "" ? e.message : String(e);
    return { exitCode: 2, stdout: "", stderr: `shred: unexpected error\n${message}\n` };
  }
}

/** Subprocess wrapper: write the strings, set the exit code, done. */
function main(): void {
  const r = runCliMain(process.argv.slice(2));
  if (r.stdout !== "") console.log(r.stdout);
  if (r.stderr !== "") process.stderr.write(r.stderr);
  // process.exit() truncates piped output at 64 KiB: it does not wait for
  // stdout to drain, so on Linux/CI (`shred f | less`) the report is cut off
  // at exactly 64 KiB, mid-line, losing the closing notes. Set the exit code
  // instead and let the streams flush.

  process.exitCode = r.exitCode;
}

/** True when this module is the process's entry (not an imported library). */
function isMainModule(): boolean {
  const argv1 = process.argv[1];
  if (argv1 === undefined) return false;
  try {
    // realpath both sides: survives tsx on Windows (drive-letter case,
    // symlinks) and vitest's import rewriting.
    return realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  try {
    main();
  } catch (e) {
    // Belt and braces: runCliMain already nets everything; IO write errors
    // land here. Still no stack trace.
    console.error("shred: unexpected error");
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(2);
  }
}
