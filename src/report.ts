// report.ts — the ONE pipeline + text report, shared by the CLI and the
// demo runner (plan section 8; issue #42).
//
// cli.ts and demo.ts used to re-implement this pipeline against the same
// plan section and had already drifted (different "Rebuilt timeline" bytes,
// missing (ts) markers, no START_UNKNOWN note, no problem/duplicate
// sections in the demo). Everything from parse to the finished report
// string now lives here exactly once; callers hand in input text and
// options, and print the returned report verbatim.
//
// Status headline priority (plan section 8): INVALID > GAPS > AMBIGUOUS >
// COMPLETE. Dropped alerts mean the history cannot be complete — a report
// that said "Dropped: 2   Status: COMPLETE" would contradict itself
// (issue #16). NO_TRAIL/gap segments remain #6's work; a no-trail group
// still outranks COMPLETE but not INVALID.

import { parseText, resolveDayYears, type ParseProblem } from "./parse.js";
import { normalise, type NormaliseProblem } from "./normalise.js";
import { dedupe, type DedupeResult } from "./dedupe.js";
import { reconstruct, groupByAcct, type ReconstructResult } from "./reconstruct.js";
import { countOrderings, type AmbiguityResult } from "./ambiguity.js";
import { formatNaira } from "./money.js";
import type { Profile } from "./profile.js";

/**
 * Options a caller may set; every field optional with the CLI's defaults.
 * `| undefined` keeps call sites that hold their own maybe-undefined values
 * (exactOptionalPropertyTypes) honest without conditional spreads.
 */
export type PipelineOptions = {
  /** Parse bank-style alerts with this JSON regex profile (plan 4B). */
  profile?: Profile | undefined;
  /** Keep alerts whose derived balance before is negative (default false). */
  allowOverdraft?: boolean;
  /** Resolve coarse MM-DD day keys to this year (plan 4B; default: none). */
  year?: number | undefined;
};

/** Run the full pipeline over one input text and compose its text report. */
export function runPipeline(
  text: string,
  opts: PipelineOptions = {},
): { report: string } {
  const parseResult = opts.profile === undefined
    ? parseText(text)
    : parseText(text, opts.profile);

  // --year resolves coarse MM-DD day keys (plain date=MM-DD and profile
  // day/month groups alike) to full dates (plan 4B).
  const parsed = opts.year !== undefined
    ? resolveDayYears(parseResult.alerts, opts.year)
    : parseResult.alerts;

  const { alerts: normalised, problems } = normalise(parsed, {
    allowOverdraft: opts.allowOverdraft ?? false,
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
        : {
            kind: "counted",
            timeline: [],
            ambiguous: false,
            orderingCount: 0,
            searchComplete: true,
            evidence: { kind: "none" },
            proven: false,
          },
    );
  }

  return {
    report: composeReport(
      parseResult.alerts.length,
      parseResult.errors,
      problems,
      dedupeResult,
      perGroup,
      ambiguity,
      opts.year !== undefined,
    ),
  };
}

/** Compose the text report (plan section 8) for the current pipeline result. */
function composeReport(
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
      } else if (amb.kind === "budget_cut") {
        // Issue #40: the search budget cut before one full ordering was
        // found — there is no ordering to display and no count to report.
        lines.push(
          "  Note: ambiguity check incomplete — the search budget ran out before one full ordering was found; order not counted.",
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
