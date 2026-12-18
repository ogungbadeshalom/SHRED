// cli.ts — the `shred` command-line entry point (plan sections 5.7, 8).
//
// Discipline (plan rule 5): bad usage or unreadable input exits 2 with a
// clear message on stderr; per-line problems are listed with line numbers
// and never stop the run; NO stack trace is ever printed for bad input.
// Exit codes: 0 normal, 1 reserved for --strict (a later issue), 2 bad
// usage / unreadable input.
//
// Status headline (plan section 8 priority): INVALID > GAPS > AMBIGUOUS >
// COMPLETE. Until the full status aggregation lands (#6), dropped alerts
// make the run INVALID — never COMPLETE with a non-zero Dropped count.

import { readFileSync } from "node:fs";
import { parseText, resolveDayYears, type ParseProblem } from "./parse.js";
import { normalise, type NormaliseProblem } from "./normalise.js";
import { dedupe, type DedupeResult } from "./dedupe.js";
import { reconstruct, groupByAcct, type ReconstructResult } from "./reconstruct.js";
import { countOrderings, type AmbiguityResult } from "./ambiguity.js";
import { formatNaira } from "./money.js";
import { loadProfile, type Profile } from "./profile.js";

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

/** Compose the text report (plan section 8) for the current pipeline result. */
function buildReport(
  alertsRead: number,
  parseProblems: readonly ParseProblem[],
  normaliseProblems: readonly NormaliseProblem[],
  dedupeResult: DedupeResult,
  perGroup: ReconstructResult[],
  ambiguity: readonly AmbiguityResult[],
  yearGiven: boolean,
): string {
  const lines: string[] = [];
  const dropped = normaliseProblems.length + parseProblems.length;

  // Status headline by plan section 8 priority: INVALID > GAPS > AMBIGUOUS >
  // COMPLETE. Dropped alerts mean the history cannot be complete — a report
  // that said "Dropped: 2   Status: COMPLETE" would contradict itself
  // (issue #16). NO_TRAIL is a later issue's gap/status aggregation; until
  // then a no-trail group still outranks COMPLETE but not INVALID.
  const flags: string[] = [];
  if (dedupeResult.removed.length > 0) flags.push("DUPLICATES");
  if (dedupeResult.possible.length > 0) flags.push("POSSIBLE_DUPLICATE");
  const anyAmbiguous = ambiguity.some((a) => a.kind === "counted" && a.ambiguous);
  const status = dropped > 0
    ? "INVALID"
    : perGroup.some((g) => g.kind === "no_trail")
      ? "GAPS" // a no-trail group means alerts are missing (issue #12 wires GAPS)
      : anyAmbiguous
        ? "AMBIGUOUS"
        : "COMPLETE";
  const statusText = flags.length > 0 ? `${status} (${flags.join(", ")})` : status;

  lines.push("Shred report");
  lines.push(
    `  Alerts read: ${alertsRead}   Duplicates removed: ${dedupeResult.removed.length}   Dropped: ${dropped}   Status: ${statusText}`,
  );

  // No-year warnings (plan 4B: a date without a year is never guessed).
  // Every surviving alert's day key is either full YYYY-MM-DD or coarse
  // MM-DD; with --year they were all resolved, so warnings only apply when
  // no year was given. A year-end crossing can never be ruled out for
  // coarse keys — unless a single distinct key is all there is, which
  // cannot span two year ends by itself.
  const coarseDays = new Set<string>();
  for (const g of perGroup) {
    if (g.kind !== "trail") continue;
    for (const a of g.timeline) {
      if (a.day !== undefined && /^\d{2}-\d{2}$/.test(a.day)) coarseDays.add(a.day);
    }
  }
  if (coarseDays.size > 0 && !yearGiven) {
    lines.push(
      "  Warning: dates are day-of-year coarse (no year given). Use --year YYYY to resolve them to real dates.",
    );
    if (coarseDays.size >= 2) {
      lines.push(
        "  Warning: the span could cross a year end; coarse day-of-year keys cannot rule that out.",
      );
    }
  }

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
  if (dedupeResult.removed.length > 0) {
    lines.push("");
    lines.push("  Exact duplicates (extras dropped, first copy kept):");
    const byId = new Map(dedupeResult.kept.map((k) => [k.id, k] as const));
    for (const r of dedupeResult.removed) {
      const twin = byId.get(r.duplicateOf);
      const twinLine = twin ? ` (line ${twin.line})` : "";
      lines.push(`    ${r.id} (line ${r.line}) is a duplicate of ${r.duplicateOf}${twinLine}`);
    }
  }
  if (dedupeResult.possible.length > 0) {
    lines.push("");
    lines.push("  Possible duplicates (kept — nothing distinguishes them):");
    for (const g of dedupeResult.possible) {
      const parts = g.ids.map((id, i) => `${id} (line ${g.lines[i]})`);
      lines.push(`    ${parts.join(" and ")} — kept both, flagged POSSIBLE_DUPLICATE`);
    }
  }

  perGroup.forEach((g, i) => {
    lines.push("");
    if (g.kind === "no_trail") {
      const label = perGroup.length > 1 ? `Group ${i + 1}: ` : "";
      lines.push(`  ${label}${g.reason}.`);
      lines.push("  Status detail: GAPS — alerts are missing between these balances.");
      return;
    }
    const label = perGroup.length > 1 ? `Timeline ${i + 1}` : "Rebuilt timeline";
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
    const amb = ambiguity[i];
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
          const posLabel = perGroup.length > 1 ? `Timeline ${i + 1}, position ` : "position ";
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

  const parseResult = profile === undefined
    ? parseText(input.text)
    : parseText(input.text, profile);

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
      result.kind === "trail" ? countOrderings(group) : { kind: "counted", timeline: [], ambiguous: false, orderingCount: 0, searchComplete: true, evidence: { kind: "none" }, proven: false },
    );
  }

  console.log(
    buildReport(
      parseResult.alerts.length,
      parseResult.errors,
      problems,
      dedupeResult,
      perGroup,
      ambiguity,
      args.year !== undefined,
    ),
  );
}

try {
  main();
} catch (e) {
  // Last-resort net: the CLI must never print a stack trace for bad input.
  console.error("shred: unexpected error");
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(2);
}
