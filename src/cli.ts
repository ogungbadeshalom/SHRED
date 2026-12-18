// cli.ts — the `shred` command-line entry point (plan sections 5.7, 8).
//
// Discipline (plan rule 5): bad usage or unreadable input exits 2 with a
// clear message on stderr; per-line problems are listed with line numbers
// and never stop the run; NO stack trace is ever printed for bad input.
// Exit codes: 0 normal, 1 reserved for --strict (a later issue), 2 bad
// usage / unreadable input.

import { readFileSync } from "node:fs";
import { parseText, type ParseProblem } from "./parse.js";
import { normalise, type NormaliseProblem } from "./normalise.js";
import { reconstruct, groupByAcct, type ReconstructResult } from "./reconstruct.js";
import { formatNaira } from "./money.js";

const USAGE = `usage: shred <file|-> [--allow-overdraft]

  file       plain-format alerts, one per line ("CR 25000.00 61240.50")
  -          read alerts from stdin
  --allow-overdraft
             keep alerts whose derived balance before is negative

example: shred demo/sample-alerts.txt`;

/** Result of argument parsing; usageError means exit 2. */
type Args =
  | { ok: true; file: string; allowOverdraft: boolean }
  | { ok: false; message: string };

function parseArgs(argv: readonly string[]): Args {
  let file: string | undefined;
  let allowOverdraft = false;
  for (const arg of argv) {
    if (arg === "--allow-overdraft") {
      allowOverdraft = true;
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
  return { ok: true, file, allowOverdraft };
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

/** Compose the text report (plan section 8) for the current pipeline result. */
function buildReport(
  alertsRead: number,
  parseProblems: readonly ParseProblem[],
  normaliseProblems: readonly NormaliseProblem[],
  perGroup: ReconstructResult[],
): string {
  const lines: string[] = [];
  const dropped = normaliseProblems.length + parseProblems.length;
  const status = perGroup.every((g) => g.kind === "trail")
    ? "COMPLETE"
    : "NO_TRAIL"; // gaps/statuses get their real names in a later issue

  lines.push("Shred report");
  lines.push(
    `  Alerts read: ${alertsRead}   Dropped: ${dropped}   Status: ${status}`,
  );

  if (parseProblems.length > 0) {
    lines.push("");
    lines.push("  Input problems (these lines were skipped):");
    for (const p of parseProblems) {
      lines.push(`    line ${p.line}: ${p.code}: ${p.message}`);
    }
  }
  if (normaliseProblems.length > 0) {
    lines.push("");
    lines.push("  Balance problems (these alerts were skipped):");
    for (const p of normaliseProblems) {
      lines.push(`    line ${p.line}: ${p.code}: ${p.message}`);
    }
  }

  perGroup.forEach((g, i) => {
    lines.push("");
    if (g.kind === "no_trail") {
      const label = perGroup.length > 1 ? `Group ${i + 1}: ` : "";
      lines.push(`  ${label}${g.reason}.`);
      return;
    }
    const label = perGroup.length > 1 ? `Timeline ${i + 1}` : "Rebuilt timeline";
    lines.push(`  ${label}:`);
    g.timeline.forEach((a, pos) => {
      lines.push(
        `    ${String(pos + 1).padStart(3)}. ${a.id}  ${a.direction} ${formatNaira(a.amount).padStart(12)}  ${formatNaira(a.balanceBefore)} -> ${formatNaira(a.balanceAfter)}${a.ts !== undefined ? "  (ts)" : ""}`,
      );
    });
    if (g.flags.includes("START_UNKNOWN")) {
      lines.push("  Note: circuit — the starting balance is unknowable from the data (START_UNKNOWN).");
    }
  });

  return lines.join("\n");
}

/** Print a short error and exit 2. Never a stack trace. */
function fail(message: string): never {
  console.error(`shred: ${message}`);
  console.error(USAGE);
  process.exit(2);
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  if (!args.ok) fail(args.message);

  const input = readInput(args.file);
  if (!input.ok) fail(input.message);

  const { alerts: parsed, errors } = parseText(input.text);
  const { alerts: clean, problems } = normalise(parsed, {
    allowOverdraft: args.allowOverdraft,
  });

  // Group by acct tag (plan section 7); reconstruct each group independently.
  const groups = groupByAcct(clean);
  const perGroup: ReconstructResult[] = [];
  for (const group of groups.values()) {
    perGroup.push(reconstruct(group));
  }

  console.log(buildReport(parsed.length, errors, problems, perGroup));
}

try {
  main();
} catch (e) {
  // Last-resort net: the CLI must never print a stack trace for bad input.
  console.error("shred: unexpected error");
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(2);
}
