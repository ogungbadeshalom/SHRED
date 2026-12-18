// cli.ts — the `shred` command-line entry point (plan sections 5.7, 8).
//
// Discipline (plan rule 5): bad usage or unreadable input exits 2 with a
// clear message on stderr; per-line problems are listed with line numbers
// and never stop the run; NO stack trace is ever printed for bad input.
// Exit codes: 0 normal, 1 reserved for --strict (a later issue), 2 bad
// usage / unreadable input.
//
// The pipeline and the text report live in report.ts (issue #42), shared
// with the demo runner; this file owns argument parsing, input reading and
// the exit-code discipline.

import { readFileSync } from "node:fs";
import { loadProfile, type Profile } from "./profile.js";
import { runPipeline } from "./report.js";

const USAGE = `usage: shred <file|-> [--profile p.json] [--year YYYY] [--allow-overdraft]

  file       alerts, one per line: plain format ("CR 25000.00 61240.50")
             by default, or the format of --profile's JSON regex profile
  -          read alerts from stdin
  --profile <file>
             parse bank-style text alerts with a JSON regex profile
             (see profiles/examplebank.json)
  --year <YYYY>
             resolve day/month dates without a year (e.g. 03/11) to this
             year; without it, such dates stay coarse day-of-year keys
  --allow-overdraft
             keep alerts whose derived balance before is negative

example: shred demo/sample-alerts.txt
         shred alerts.txt --profile profiles/examplebank.json --year 2026`;

/** Result of argument parsing; usageError means exit 2. */
type Args =
  | { ok: true; file: string; allowOverdraft: boolean; profileFile?: string; year?: number }
  | { ok: false; message: string };

function parseArgs(argv: readonly string[]): Args {
  let file: string | undefined;
  let allowOverdraft = false;
  let profileFile: string | undefined;
  let year: number | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--allow-overdraft") {
      allowOverdraft = true;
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
  const args: Args = { ok: true, file, allowOverdraft };
  if (profileFile !== undefined) (args as Extract<Args, { ok: true }>).profileFile = profileFile;
  if (year !== undefined) (args as Extract<Args, { ok: true }>).year = year;
  return args;
}

/** Read the input file, or stdin for "-". Returns the error message on failure. */
function readInput(file: string): { ok: true; text: string } | { ok: false; message: string } {
  if (file === "-") {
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

/** Print a short error and exit 2. Never a stack trace. */
function fail(message: string): never {
  console.error(`shred: ${message}`);
  console.error(USAGE);
  process.exit(2);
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

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  if (!args.ok) fail(args.message);

  let profile: Profile | undefined;
  if (args.profileFile !== undefined) {
    const loaded = readProfile(args.profileFile);
    if (!loaded.ok) fail(loaded.message);
    profile = loaded.profile;
  }

  const input = readInput(args.file);
  if (!input.ok) fail(input.message);

  const { report } = runPipeline(input.text, {
    profile,
    allowOverdraft: args.allowOverdraft,
    year: args.year,
  });
  console.log(report);
}

try {
  main();
} catch (e) {
  // Last-resort net: the CLI must never print a stack trace for bad input.
  console.error("shred: unexpected error");
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(2);
}
