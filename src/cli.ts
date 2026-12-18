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
// cannot survive JSON.stringify (plan rule 3).
//
// runCliMain is the in-process entry point the property tests drive; main()
// is a thin subprocess wrapper around it. Neither throws on bad input, and
// neither prints a stack trace.
//
// Status headline (plan section 8 priority): INVALID > GAPS > AMBIGUOUS >
// COMPLETE. Dropped alerts make the run INVALID — never COMPLETE with a
// non-zero Dropped count.

import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseText, resolveDayYears, type ParseProblem } from "./parse.js";
import { normalise, type NormaliseProblem, type NormalisedAlert } from "./normalise.js";
import { dedupe, type DedupeResult } from "./dedupe.js";
import { reconstruct, groupByAcct, type ReconstructResult } from "./reconstruct.js";
import { countOrderings, type AmbiguityResult } from "./ambiguity.js";
import { formatNaira } from "./money.js";
import { loadProfile, type Profile } from "./profile.js";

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

/** The run's final status headline, by plan section 8 priority. */
export type ReportStatus = "COMPLETE" | "GAPS" | "AMBIGUOUS" | "INVALID";

/** Everything the report builders need from one pipeline run. */
type RunData = {
  alertsRead: number;
  parseProblems: readonly ParseProblem[];
  normaliseProblems: readonly NormaliseProblem[];
  dedupe: DedupeResult;
  perGroup: readonly ReconstructResult[];
  ambiguity: readonly AmbiguityResult[];
  yearGiven: boolean;
};

/**
 * Status headline by plan section 8 priority: INVALID > GAPS > AMBIGUOUS >
 * COMPLETE. Dropped alerts mean the history cannot be complete — a report
 * that said "Dropped: 2   Status: COMPLETE" would contradict itself
 * (issue #16). NO_TRAIL means alerts are missing (#6 wires GAPS). Duplicate
 * flags ride along without changing the status (duplicates were removed, so
 * the surviving history is still complete).
 */
function computeStatus(data: RunData): { status: ReportStatus; flags: string[] } {
  const dropped = data.normaliseProblems.length + data.parseProblems.length;
  const flags: string[] = [];
  if (data.dedupe.removed.length > 0) flags.push("DUPLICATES");
  if (data.dedupe.possible.length > 0) flags.push("POSSIBLE_DUPLICATE");
  const anyAmbiguous = data.ambiguity.some((a) => a.kind === "counted" && a.ambiguous);
  const status: ReportStatus = dropped > 0
    ? "INVALID"
    : data.perGroup.some((g) => g.kind === "no_trail")
      ? "GAPS" // a no-trail group means alerts are missing
      : anyAmbiguous
        ? "AMBIGUOUS"
        : "COMPLETE";
  return { status, flags };
}

/**
 * No-year warnings (plan 4B: a date without a year is never guessed). Every
 * surviving alert's day key is either full YYYY-MM-DD or coarse MM-DD; with
 * --year they were all resolved, so warnings only apply when no year was
 * given. A year-end crossing can never be ruled out for coarse keys —
 * unless a single distinct key is all there is, which cannot span two year
 * ends by itself.
 */
function coarseDayWarnings(data: RunData): string[] {
  const coarseDays = new Set<string>();
  for (const g of data.perGroup) {
    if (g.kind !== "trail") continue;
    for (const a of g.timeline) {
      if (a.day !== undefined && /^\d{2}-\d{2}$/.test(a.day)) coarseDays.add(a.day);
    }
  }
  if (coarseDays.size === 0 || data.yearGiven) return [];
  const warnings = [
    "Warning: dates are day-of-year coarse (no year given). Use --year YYYY to resolve them to real dates.",
  ];
  if (coarseDays.size >= 2) {
    warnings.push(
      "Warning: the span could cross a year end; coarse day-of-year keys cannot rule that out.",
    );
  }
  return warnings;
}

/** Compose the text report (plan section 8) for the current pipeline result. */
function buildReport(data: RunData, warnings: readonly string[]): string {
  const lines: string[] = [];
  const dropped = data.normaliseProblems.length + data.parseProblems.length;
  const { status, flags } = computeStatus(data);
  const statusText = flags.length > 0 ? `${status} (${flags.join(", ")})` : status;

  lines.push("Shred report");
  lines.push(
    `  Alerts read: ${data.alertsRead}   Duplicates removed: ${data.dedupe.removed.length}   Dropped: ${dropped}   Status: ${statusText}`,
  );

  for (const w of warnings) lines.push(`  ${w}`);

  if (data.parseProblems.length > 0) {
    lines.push("");
    lines.push("  Input problems (these lines were skipped):");
    for (const p of data.parseProblems) {
      lines.push(`    line ${p.line}: ${p.code}: ${p.message}`);
    }
  }
  if (data.normaliseProblems.length > 0) {
    lines.push("");
    lines.push("  Balance problems (these alerts were skipped):");
    for (const p of data.normaliseProblems) {
      lines.push(`    line ${p.line}: ${p.code}: ${p.message}`);
    }
  }
  if (data.dedupe.removed.length > 0) {
    lines.push("");
    lines.push("  Exact duplicates (extras dropped, first copy kept):");
    const byId = new Map(data.dedupe.kept.map((k) => [k.id, k] as const));
    for (const r of data.dedupe.removed) {
      const twin = byId.get(r.duplicateOf);
      const twinLine = twin ? ` (line ${twin.line})` : "";
      lines.push(`    ${r.id} (line ${r.line}) is a duplicate of ${r.duplicateOf}${twinLine}`);
    }
  }
  if (data.dedupe.possible.length > 0) {
    lines.push("");
    lines.push("  Possible duplicates (kept — nothing distinguishes them):");
    for (const g of data.dedupe.possible) {
      const parts = g.ids.map((id, i) => `${id} (line ${g.lines[i]})`);
      lines.push(`    ${parts.join(" and ")} — kept both, flagged POSSIBLE_DUPLICATE`);
    }
  }

  data.perGroup.forEach((g, i) => {
    lines.push("");
    if (g.kind === "no_trail") {
      const label = data.perGroup.length > 1 ? `Group ${i + 1}: ` : "";
      lines.push(`  ${label}${g.reason}.`);
      lines.push("  Status detail: GAPS — alerts are missing between these balances.");
      return;
    }
    const label = data.perGroup.length > 1 ? `Timeline ${i + 1}` : "Rebuilt timeline";
    lines.push(`  ${label}:`);
    g.timeline.forEach((a, pos) => {
      const when =
        a.ts !== undefined ? "  (ts)" : a.day !== undefined ? `  (day ${a.day})` : "";
      lines.push(
        `    ${String(pos + 1).padStart(3)}. ${a.id}  ${a.direction} ${formatNaira(a.amount).padStart(12)}  ${formatNaira(a.balanceBefore)} -> ${formatNaira(a.balanceAfter)}${when}`,
      );
    });
    if (g.flags.includes("START_UNKNOWN")) {
      lines.push("  Note: circuit — the starting balance is unknowable from the data (START_UNKNOWN).");
    }

    // Step 3 (issue #12): report what the bounded ambiguity count found.
    const amb = data.ambiguity[i];
    if (amb) {
      if (amb.kind === "skipped") {
        lines.push(
          `  Note: ambiguity check skipped — too many alerts (${amb.edges.toLocaleString("en-GB")} > 5,000); order not counted.`,
        );
      } else if (amb.ambiguous) {
        const howMany = amb.searchComplete
          ? `${amb.orderingCount}`
          : `at least ${amb.orderingCount}`;
        lines.push(`  AMBIGUOUS: ${howMany} valid orderings fit this data.`);
        if (amb.firstDivergence) {
          const posLabel = data.perGroup.length > 1 ? `Timeline ${i + 1}, position ` : "position ";
          lines.push(
            `    First divergence: ${posLabel}${amb.firstDivergence.position + 1} — ` +
              `${amb.firstDivergence.alertA.id} vs ${amb.firstDivergence.alertB.id} ` +
              `(${formatNaira(amb.firstDivergence.alertA.amount)} ${amb.firstDivergence.alertA.direction} vs ` +
              `${formatNaira(amb.firstDivergence.alertB.amount)} ${amb.firstDivergence.alertB.direction}).`,
          );
        }
        if (!amb.proven) {
          lines.push(
            "    The order shown is the deterministic choice, NOT proven by the data.",
          );
        } else {
          lines.push("    The order shown agrees with the timestamps/dates (proven by that evidence).");
        }
      }
    }
  });

  return lines.join("\n");
}

// --- --json report (issue #7) -------------------------------------------------
//
// Same data as the text report, machine-readable. Plan rule 3: money is
// bigint kobo, and JSON.stringify(bigint) throws — so every money value is
// a { kobo, naira } pair of plain strings.

type JsonMoney = { kobo: string; naira: string };

function jsonMoney(kobo: bigint): JsonMoney {
  return { kobo: kobo.toString(), naira: formatNaira(kobo) };
}

function jsonAlert(a: NormalisedAlert): Record<string, unknown> {
  const o: Record<string, unknown> = {
    id: a.id,
    line: a.line,
    direction: a.direction,
    amount: jsonMoney(a.amount),
    balanceBefore: jsonMoney(a.balanceBefore),
    balanceAfter: jsonMoney(a.balanceAfter),
  };
  if (a.ts !== undefined) o.ts = a.ts;
  if (a.day !== undefined) o.day = a.day;
  if (a.ref !== undefined) o.ref = a.ref;
  if (a.acct !== undefined) o.acct = a.acct;
  return o;
}

function jsonAmbiguity(a: AmbiguityResult): Record<string, unknown> {
  if (a.kind === "skipped") return { kind: "skipped", edges: a.edges };
  const o: Record<string, unknown> = {
    kind: "counted",
    ambiguous: a.ambiguous,
    orderingCount: a.orderingCount,
    searchComplete: a.searchComplete,
    proven: a.proven,
    evidence: a.evidence.kind,
  };
  if (a.firstDivergence !== undefined) {
    o.firstDivergence = {
      position: a.firstDivergence.position,
      alertA: {
        id: a.firstDivergence.alertA.id,
        direction: a.firstDivergence.alertA.direction,
        amount: jsonMoney(a.firstDivergence.alertA.amount),
      },
      alertB: {
        id: a.firstDivergence.alertB.id,
        direction: a.firstDivergence.alertB.direction,
        amount: jsonMoney(a.firstDivergence.alertB.amount),
      },
    };
  }
  return o;
}

function buildJsonReport(
  data: RunData,
  status: ReportStatus,
  flags: readonly string[],
  warnings: readonly string[],
): string {
  const byId = new Map(data.dedupe.kept.map((k) => [k.id, k] as const));
  const removed = data.dedupe.removed.map((r) => {
    const twin = byId.get(r.duplicateOf);
    const o: Record<string, unknown> = {
      id: r.id,
      line: r.line,
      duplicateOf: r.duplicateOf,
    };
    if (twin !== undefined) o.duplicateOfLine = twin.line;
    return o;
  });
  const timelines = data.perGroup.map((g, i) => {
    if (g.kind === "no_trail") return { kind: "no_trail", reason: g.reason };
    const amb = data.ambiguity[i];
    return {
      kind: "trail",
      alerts: g.timeline.map(jsonAlert),
      flags: g.flags,
      ambiguity: amb !== undefined ? jsonAmbiguity(amb) : null,
    };
  });
  const report = {
    status,
    flags,
    alertsRead: data.alertsRead,
    duplicatesRemoved: data.dedupe.removed.length,
    dropped: data.normaliseProblems.length + data.parseProblems.length,
    parseProblems: data.parseProblems.map((p) => ({
      line: p.line,
      code: p.code,
      message: p.message,
    })),
    balanceProblems: data.normaliseProblems.map((p) => ({
      line: p.line,
      code: p.code,
      message: p.message,
    })),
    duplicates: {
      removed,
      possible: data.dedupe.possible.map((g) => ({ ids: g.ids, lines: g.lines })),
    },
    warnings,
    timelines,
  };
  return JSON.stringify(report, null, 2);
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

  const parseResult = profile === undefined
    ? parseText(input.text)
    : parseText(input.text, profile);

  // Input-level problems (line 0 — e.g. the over-cap line count) are not
  // per-line noise: the run as a whole did not happen, so there is no
  // report at all — clear message, exit 2 (plan section 9: 200,001 lines
  // rejected with a clear message).
  const inputProblem = parseResult.errors.find((p) => p.line === 0);
  if (inputProblem !== undefined) return usageFail(inputProblem.message);

  // --year resolves coarse MM-DD day keys (plain date=MM-DD and profile
  // day/month groups alike) to full dates (plan 4B).
  const parsed = args.year !== undefined
    ? resolveDayYears(parseResult.alerts, args.year)
    : parseResult.alerts;

  const { alerts: normalised, problems } = normalise(parsed, {
    allowOverdraft: args.allowOverdraft,
  });

  // Dedupe runs before reconstruction (plan section 6): the cleaned set
  // feeds reconstruct, and the flags surface in the report status.
  const dedupeResult = dedupe(normalised);

  // Group by acct tag (plan section 7); reconstruct each group independently.
  const groups = groupByAcct(dedupeResult.kept);
  const perGroup: ReconstructResult[] = [];
  const ambiguity: AmbiguityResult[] = [];
  for (const group of groups.values()) {
    const result = reconstruct(group);
    perGroup.push(result);
    // Step 3 runs only where a single trail EXISTS: counting orderings of a
    // gappy graph is meaningless — #6's gap filling owns that path.
    ambiguity.push(
      result.kind === "trail"
        ? countOrderings(group)
        : { kind: "counted", timeline: [], ambiguous: false, orderingCount: 0, searchComplete: true, evidence: { kind: "none" }, proven: false },
    );
  }

  const data: RunData = {
    alertsRead: parseResult.alerts.length,
    parseProblems: parseResult.errors,
    normaliseProblems: problems,
    dedupe: dedupeResult,
    perGroup,
    ambiguity,
    yearGiven: args.year !== undefined,
  };
  const { status, flags } = computeStatus(data);
  const warnings = coarseDayWarnings(data);
  const stdout = args.json
    ? buildJsonReport(data, status, flags, warnings)
    : buildReport(data, warnings);

  // Exit codes (issue #7): 0 any status; 1 not COMPLETE under --strict;
  // 2 handled above via usageFail.
  const exitCode = args.strict && status !== "COMPLETE" ? 1 : 0;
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
  process.exit(r.exitCode);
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
