// report.ts — the ONE pipeline + text report, shared by the CLI and the
// demo runner (plan section 8; issues #42 and #6).
//
// cli.ts and demo.ts used to re-implement this pipeline against the same
// plan section and had already drifted. Everything from parse to the
// finished report string now lives here exactly once; callers hand in input
// text and options, and print the returned report verbatim.
//
// Gap filling (issue #6): a no-trail group is no longer a dead end —
// reconstruct() returns segments separated by gaps, and composeReport
// renders them as Segment lines with balances alternating with GAP lines
// carrying the net movement (never invented transactions). A segments group
// makes the headline GAPS.
//
// Status headline priority (plan section 8): INVALID > GAPS > AMBIGUOUS >
// COMPLETE. Dropped alerts mean the history cannot be complete — a report
// that said "Dropped: 2   Status: COMPLETE" would contradict itself
// (issue #16).
//
// --json (issue #7): the same data machine-readable. Money is always a
// { kobo, naira } pair of JSON strings — bigint cannot survive
// JSON.stringify (plan rule 3).

import { parseText, resolveDayYears, type ParseProblem } from "./parse.js";
import { normalise, type NormaliseProblem, type NormalisedAlert } from "./normalise.js";
import { dedupe, type DedupeResult } from "./dedupe.js";
import { reconstruct, groupByAcct, type ReconstructResult } from "./reconstruct.js";
import { countOrderings, type AmbiguityResult } from "./ambiguity.js";
import { tsCrossCheck, type TsCheckResult } from "./timestamp.js";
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

/** The run's final status headline, by plan section 8 priority. */
export type ReportStatus = "COMPLETE" | "GAPS" | "AMBIGUOUS" | "INVALID";

/** Everything the report builders compose from: one full pipeline run. */
export type PipelineData = {
  alertsRead: number;
  parseProblems: readonly ParseProblem[];
  normaliseProblems: readonly NormaliseProblem[];
  dedupe: DedupeResult;
  perGroup: readonly ReconstructResult[];
  ambiguity: readonly AmbiguityResult[];
  /**
   * Step 5 (issue #13): one timestamp cross-check per group, aligned with
   * perGroup. Entries are undefined where the check does not apply (no ts on
   * every alert, or a segments/no-trail group — a ts break over a gap is a
   * gap, and #6's ORDER_UNKNOWN owns ts usage there).
   */
  tsChecks: readonly (TsCheckResult | undefined)[];
  /**
   * Set when the run holds BOTH acct-tagged and untagged alerts (issue #13):
   * the untagged group's separation is a guess the report must flag, not a
   * proven account boundary. Value is the group index under the undefined
   * acct key.
   */
  untaggedGroupIndex?: number | undefined;
  yearGiven: boolean;
};

/**
 * Status headline by plan section 8 priority: INVALID > GAPS > AMBIGUOUS >
 * COMPLETE. Dropped alerts mean the history cannot be complete — a report
 * that said "Dropped: 2   Status: COMPLETE" would contradict itself
 * (issue #16). A segments or no-trail group means alerts are missing
 * (GAPS). Duplicate flags ride along without changing the headline
 * (duplicates were removed, so the surviving history is still complete).
 */
function computeStatus(data: PipelineData): { status: ReportStatus; flags: string[] } {
  const dropped = data.normaliseProblems.length + data.parseProblems.length;
  const flags: string[] = [];
  // One flag per name: two groups each raising ORDER_UNKNOWN say the same
  // thing once (issue #66) — the status line lists the flag SET, not a count.
  const seen = new Set<string>();
  const push = (f: string): void => {
    if (seen.has(f)) return;
    seen.add(f);
    flags.push(f);
  };
  if (data.dedupe.removed.length > 0) push("DUPLICATES");
  if (data.dedupe.possible.length > 0) push("POSSIBLE_DUPLICATE");
  // Every reconstruction flag from every group is shown (a run can carry
  // several at once); ORDER_UNKNOWN etc. ride under any headline.
  for (const g of data.perGroup) {
    if (g.kind === "no_trail") continue;
    for (const f of g.flags) push(f);
  }
  // Step 5 (issue #13): a strict break — a ts-claimed step the chain cannot
  // explain — is TIMESTAMP_CONFLICT. Shown, never hidden or silently
  // resolved; the headline is untouched (a conflicted chain is still
  // complete, and plan section 8 keeps flags under the headline).
  const anyConflict = data.tsChecks.some(
    (c) => c !== undefined && c.kind === "checked" && c.strictBreaks.length > 0,
  );
  if (anyConflict) push("TIMESTAMP_CONFLICT");
  // Issue #13: tagged and untagged alerts in one run — the untagged group's
  // account identity is a guess, so flag it rather than silently merge.
  if (data.untaggedGroupIndex !== undefined) push("UNTAGGED_ACCOUNTS");
  const anyAmbiguous = data.ambiguity.some((a) => a.kind === "counted" && a.ambiguous);
  const status: ReportStatus = dropped > 0
    ? "INVALID"
    : data.perGroup.some((g) => g.kind === "segments" || g.kind === "no_trail")
      ? "GAPS" // a gappy group means alerts are missing (issue #6)
      : anyAmbiguous
        ? "AMBIGUOUS"
        : "COMPLETE";
  return { status, flags };
}

/**
 * No-year warnings (plan 4B: a date without a year is never guessed). Every
 * surviving alert's day key is either full YYYY-MM-DD or coarse MM-DD; with
 * a year option they were all resolved, so warnings only apply when no year
 * was given. A year-end crossing can never be ruled out for coarse keys —
 * unless a single distinct key is all there is, which cannot span two year
 * ends by itself.
 */
function coarseDayWarnings(data: PipelineData): string[] {
  const coarseDays = new Set<string>();
  for (const g of data.perGroup) {
    if (g.kind !== "trail" && g.kind !== "segments") continue;
    // Both shapes hold real alerts: a trail's timeline, a segments group's
    // segment arrays (gap edges carry no alerts and no day keys).
    const alertLists: readonly NormalisedAlert[][] = g.kind === "trail"
      ? [g.timeline]
      : g.segments.map((s) => s.alerts);
    for (const list of alertLists) {
      for (const a of list) {
        if (a.day !== undefined && /^\d{2}-\d{2}$/.test(a.day)) coarseDays.add(a.day);
      }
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

/** One runPipeline result: the text report, its data, and the headline. */
export type PipelineResult = {
  /** The text report (plan section 8), byte-identical to the CLI's stdout. */
  report: string;
  /** The data the report was composed from (the --json builder's input). */
  data: PipelineData;
  status: ReportStatus;
  flags: string[];
  /** Coarse-day warnings shown under the headline (also in the JSON). */
  warnings: string[];
  /**
   * Defined only when the WHOLE run was rejected by an input-level (line 0)
   * parse problem — the over-cap line count today. The composed report then
   * lists the rejection, but a CLI caller must not print it as a normal run:
   * the run did not happen (issue #7 turns this into exit 2 with the clear
   * message). Demo callers can print it verbatim as they do any report.
   */
  inputProblem?: ParseProblem | undefined;
};

/** Run the full pipeline over one input text and compose its text report. */
export function runPipeline(text: string, opts: PipelineOptions = {}): PipelineResult {
  const parseResult = opts.profile === undefined
    ? parseText(text)
    : parseText(text, opts.profile);

  // Input-level problems (line 0) reject the whole run; the caller decides
  // how to surface them (CLI: exit 2; demo: print the report as usual).
  const inputProblem = parseResult.errors.find((p) => p.line === 0);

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
  const tsChecks: (TsCheckResult | undefined)[] = [];
  let untaggedGroupIndex: number | undefined;
  let groupIndex = 0;
  for (const [acct, group] of groups.entries()) {
    if (acct === undefined) untaggedGroupIndex = groupIndex;
    groupIndex += 1;
    const result = reconstruct(group);
    perGroup.push(result);
    // Step 3 runs only where a single trail EXISTS: counting orderings of a
    // gappy graph is meaningless — #6's gap filling owns that path.
    const amb: AmbiguityResult = result.kind === "trail"
      ? countOrderings(group)
      : {
          kind: "counted",
          timeline: [],
          ambiguous: false,
          orderingCount: 0,
          searchComplete: true,
          evidence: { kind: "none" },
          proven: false,
        };
    ambiguity.push(amb);
    // Issue #56 BUG A: there is ONE ordering per trail group and both
    // renderers (text + --json) must show it. When the ambiguity search
    // picked an ordering by ts/day evidence (or any other choice), that is
    // the timeline its notes describe — so it replaces reconstruct's
    // deterministic walk here, at the source. A counted result always
    // carries a complete valid ordering (property suite, issue #40); the
    // empty-timeline fallbacks (not-a-trail) and budget_cut keep
    // reconstruct's timeline.
    if (
      result.kind === "trail" &&
      amb.kind === "counted" &&
      amb.timeline.length > 0
    ) {
      result.timeline = amb.timeline;
    }
    // Step 5 (issue #13): cross-check ts against the balance chain — but only
    // for a clean trail group. In a segments group a ts break lands on a gap,
    // which Step 4 already reports honestly; counting it again as a conflict
    // would double-report the same hole. undefined = check not applicable.
    tsChecks.push(
      result.kind === "trail"
        ? tsCrossCheck(group)
        : undefined,
    );
  }
  // The flag fires only when the untagged group shares the run with TAGGED
  // alerts: an all-untagged run is the normal single-account shape, not a
  // guess about account identity.
  if (untaggedGroupIndex !== undefined && groups.size === 1) {
    untaggedGroupIndex = undefined;
  }

  const data: PipelineData = {
    alertsRead: parseResult.alerts.length,
    parseProblems: parseResult.errors,
    normaliseProblems: problems,
    dedupe: dedupeResult,
    perGroup,
    ambiguity,
    tsChecks,
    ...(untaggedGroupIndex !== undefined ? { untaggedGroupIndex } : {}),
    yearGiven: opts.year !== undefined,
  };
  const { status, flags } = computeStatus(data);
  const warnings = coarseDayWarnings(data);
  return {
    report: composeReport(data, warnings),
    data,
    status,
    flags,
    warnings,
    ...(inputProblem !== undefined ? { inputProblem } : {}),
  };
}

/**
 * Compose the text report (plan section 8) for a pipeline run. For a
 * segments group the shape is:
 *   Segment 1 (14 alerts): balance 120,000.00 -> 61,240.50
 *   GAP: missing alerts, net DR 18,300.00 (61,240.50 -> 42,940.50)
 *   Segment 2 (15 alerts): balance 42,940.50 -> 90,010.00
 * followed by the rebuilt timeline of every real alert.
 */
function composeReport(data: PipelineData, warnings: readonly string[]): string {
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
    const multi = data.perGroup.length > 1;

    if (g.kind === "no_trail") {
      // Unreachable through runPipeline (reconstruct only returns trail or
      // segments), kept for type exhaustiveness.
      const label = multi ? `Group ${i + 1}: ` : "";
      lines.push(`  ${label}${g.reason}.`);
      return;
    }

    const label = multi ? `Timeline ${i + 1}` : "Rebuilt timeline";

    if (g.kind === "segments") {
      // Segments with balances + GAP lines with net movement (issue #6).
      // Segments and gaps ALTERNATE: segment, gap, segment, ... segment.
      // Empty segments (the walk hopped straight between two gap edges) are
      // skipped in the segment listing but their gaps still show.
      const head = multi ? `Segments ${i + 1}` : "Segments";
      const realCount = g.segments.filter((s) => s.alerts.length > 0).length;
      lines.push(`  ${head} (${realCount} segment${realCount === 1 ? "" : "s"}):`);
      // Empty segments (issue #64) are skipped in the listing, so displayed
      // segments get their own counter: the numbers stay consecutive
      // 1..realCount and match the header. The gap index stays the array
      // index — gaps[i] sits between segments[i] and segments[i+1] whether or
      // not either is empty.
      let segNo = 0;
      g.segments.forEach((seg, si) => {
        if (si > 0) {
          const gap = g.gaps[si - 1] as { from: bigint; to: bigint; net: bigint };
          lines.push(
            `  GAP: missing alerts, net ${netLabel(gap.net)} (${formatNaira(gap.from)} -> ${formatNaira(gap.to)})`,
          );
        }
        if (seg.alerts.length > 0) {
          segNo += 1;
          const first = seg.alerts[0] as NormalisedAlert;
          const last = seg.alerts[seg.alerts.length - 1] as NormalisedAlert;
          lines.push(
            `  Segment ${segNo} (${seg.alerts.length} alert${seg.alerts.length === 1 ? "" : "s"}): balance ${formatNaira(first.balanceBefore)} -> ${formatNaira(last.balanceAfter)}`,
          );
        }
      });
      if (g.flags.includes("ORDER_UNKNOWN")) {
        lines.push(
          "  Note: segment order and gap pairing are a best guess — no timestamps/dates prove them (ORDER_UNKNOWN).",
        );
      }
      if (g.flags.includes("START_UNKNOWN")) {
        lines.push(
          "  Note: circuit — the starting balance is unknowable from the data (START_UNKNOWN).",
        );
      }
      reportUntaggedNote(data, i, lines);
    } else {
      lines.push(`  ${label}:`);
      g.timeline.forEach((a, pos) => lines.push(timelineLine(pos + 1, a)));
      if (g.flags.includes("START_UNKNOWN")) {
        lines.push(
          "  Note: circuit — the starting balance is unknowable from the data (START_UNKNOWN).",
        );
      }
      // Step 3 (issue #12): report what the bounded ambiguity count found.
      const amb = data.ambiguity[i];
      if (amb) reportAmbiguity(amb, lines, i, multi);
      // Step 5 (issue #13): the timestamp cross-check verdict — when the ts
      // order disagrees with the balance chain, show BOTH, never pick one.
      const tsCheck = data.tsChecks[i];
      if (tsCheck) reportTsCheck(tsCheck, g.timeline, lines);
      reportUntaggedNote(data, i, lines);
      return;
    }

    // The segments shape ends with the rebuilt timeline: every real alert in
    // rebuilt order, positions shared across segments. (The trail branch
    // printed its own timeline and returned above.)
    lines.push(`  ${label}:`);
    let pos = 0;
    for (const seg of g.segments) {
      for (const a of seg.alerts) {
        pos += 1;
        lines.push(timelineLine(pos, a));
      }
    }
  });

  return lines.join("\n");
}

/** One timeline row (shared by the trail and segments shapes). */
function timelineLine(pos: number, a: NormalisedAlert): string {
  const when =
    a.ts !== undefined ? "  (ts)" : a.day !== undefined ? `  (day ${a.day})` : "";
  return `    ${String(pos).padStart(3)}. ${a.id}  ${a.direction} ${formatNaira(a.amount).padStart(12)}  ${formatNaira(a.balanceBefore)} -> ${formatNaira(a.balanceAfter)}${when}`;
}

/** Signed net as "CR x" or "DR x" (credit = the account gained). */
function netLabel(net: bigint): string {
  return net >= 0n ? `CR ${formatNaira(net)}` : `DR ${formatNaira(-net)}`;
}

/**
 * Step 5 verdict (issue #13): when the timestamp order has strict breaks —
 * steps the timestamps claim but the balance chain cannot explain — render
 * BOTH orderings side by side, never silently preferring one (plan section
 * 7: "flag TIMESTAMP_CONFLICT and show both. Do not hide the conflict.").
 * Rows reuse the timeline row shape, with the full ISO ts instead of a bare
 * marker so the reader can verify the claimed order themselves.
 */
function reportTsCheck(
  check: TsCheckResult,
  timeline: readonly NormalisedAlert[],
  lines: string[],
): void {
  if (check.kind === "skipped") {
    lines.push(
      `  Note: timestamp cross-check skipped — too many alerts (${check.edges.toLocaleString("en-GB")} > 5,000).`,
    );
    return;
  }
  if (check.strictBreaks.length === 0) return; // agrees (or ties only): nothing to report

  const row = (a: NormalisedAlert): string => {
    const when = a.ts !== undefined
      ? `  at ${new Date(a.ts).toISOString()}`
      : a.day !== undefined
        ? `  (day ${a.day})`
        : "";
    return `      ${a.id}  ${a.direction} ${formatNaira(a.amount).padStart(12)}  ${formatNaira(a.balanceBefore)} -> ${formatNaira(a.balanceAfter)}${when}`;
  };

  lines.push(
    "  TIMESTAMP_CONFLICT: the timestamps and the balance chain disagree — both orderings are shown, neither is chosen.",
  );
  lines.push("    Balance-chain order (what the balances prove):");
  for (const a of timeline) lines.push(row(a));
  lines.push("    Timestamp order (what the ts values claim):");
  check.order.forEach((a, i) => {
    lines.push(row(a));
    // Name every strict break right where it happens in the ts order.
    if (check.strictBreaks.includes(i)) {
      lines.push(`        -- ts order breaks the chain after this alert (position ${i + 1}) --`);
    }
  });
}

/**
 * Issue #13: when the run holds both tagged and untagged alerts, the
 * untagged group's account identity is a guess — the flag says so instead of
 * silently merging or silently separating.
 */
function reportUntaggedNote(
  data: PipelineData,
  groupIndex: number,
  lines: string[],
): void {
  if (data.untaggedGroupIndex !== groupIndex) return;
  lines.push(
    "  Note: this group has no acct tag while other alerts carry one (UNTAGGED_ACCOUNTS) — treating it as its own account is a guess, not proven by the data.",
  );
}

/** The Step 3 ambiguity verdict for one trail group (unchanged since #12). */
function reportAmbiguity(
  amb: AmbiguityResult,
  lines: string[],
  groupIndex: number,
  multi: boolean,
): void {
  if (amb.kind === "skipped") {
    lines.push(
      `  Note: ambiguity check skipped — too many alerts (${amb.edges.toLocaleString("en-GB")} > 5,000); order not counted.`,
    );
    return;
  }
  if (amb.kind === "budget_cut") {
    // Issue #40: the search budget cut before one full ordering was found —
    // there is no ordering to display and no count to report.
    lines.push(
      "  Note: ambiguity check incomplete — the search budget ran out before one full ordering was found; order not counted.",
    );
    return;
  }
  if (!amb.ambiguous) {
    // Issue #56 BUG B: the budget cut the search AFTER one ordering was
    // found but BEFORE exhaustion — one ordering exists (it is shown), but
    // the count is a lower bound and uniqueness is NOT proven. The text
    // report must say so (the --json already exposes searchComplete:false):
    // a plain COMPLETE headline with no note would claim more than we know.
    if (!amb.searchComplete) {
      lines.push(
        "  Note: the order search hit its budget after finding this one ordering — " +
          "the count is incomplete, so more orderings could exist (not proven).",
      );
    }
    return;
  }
  const howMany = amb.searchComplete ? `${amb.orderingCount}` : `at least ${amb.orderingCount}`;
  lines.push(`  AMBIGUOUS: ${howMany} valid orderings fit this data.`);
  if (amb.firstDivergence) {
    const posLabel = multi ? `Timeline ${groupIndex + 1}, position ` : "position ";
    lines.push(
      `    First divergence: ${posLabel}${amb.firstDivergence.position + 1} — ` +
        `${amb.firstDivergence.alertA.id} vs ${amb.firstDivergence.alertB.id} ` +
        `(${formatNaira(amb.firstDivergence.alertA.amount)} ${amb.firstDivergence.alertA.direction} vs ` +
        `${formatNaira(amb.firstDivergence.alertB.amount)} ${amb.firstDivergence.alertB.direction}).`,
    );
  }
  lines.push(
    amb.proven
      ? "    The order shown agrees with the timestamps/dates (proven by that evidence)."
      : "    The order shown is the deterministic choice, NOT proven by the data.",
  );
}

// --- --json report (issue #7) -------------------------------------------------
//
// The same data machine-readable. Plan rule 3: money is bigint kobo, and
// JSON.stringify(bigint) throws — so every money value is a { kobo, naira }
// pair of plain strings.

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
  if (a.kind === "budget_cut") {
    // Issue #40: no ordering to show, no count to report — name the cap.
    // (Issue #55: before this branch existed, budget_cut fell into the
    // counted branch below, read a.evidence.kind on undefined and crashed
    // the --json CLI with exit 2.)
    return { kind: "budget_cut", edges: a.edges };
  }
  // Both cap kinds returned above: `a` is narrowed to AmbiguityCounted, so
  // TypeScript rejects any future kind that lacks these fields here.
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

/** Compose the --json report (issue #7) from a runPipeline result. */
export function buildJsonReport(
  data: PipelineData,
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
    const tsCheck = data.tsChecks[i];
    const conflicted =
      tsCheck !== undefined && tsCheck.kind === "checked" && tsCheck.strictBreaks.length > 0;
    return {
      kind: g.kind === "segments" ? "segments" : "trail",
      // Real alerts in rebuilt order (gap edges carry no alerts).
      alerts: (g.kind === "segments" ? g.segments.flatMap((s) => s.alerts) : g.timeline).map(jsonAlert),
      flags: g.flags,
      // Gap edges are part of a segments group's story (issue #6): balances
      // and net movement only, never invented transactions.
      ...(g.kind === "segments"
        ? {
            gaps: g.gaps.map((gp) => ({
              from: jsonMoney(gp.from),
              to: jsonMoney(gp.to),
              net: jsonMoney(gp.net),
            })),
          }
        : {}),
      ambiguity: amb !== undefined ? jsonAmbiguity(amb) : null,
      // Step 5 (issue #13): present only when the ts order actually
      // contradicts the chain — absent otherwise, so consumers never have to
      // inspect an empty conflict object.
      ...(conflicted && tsCheck.kind === "checked" && g.kind === "trail"
        ? {
            tsConflict: {
              balanceOrder: g.timeline.map((a) => a.id),
              tsOrder: tsCheck.order.map((a) => a.id),
              breaks: tsCheck.breaks,
              strictBreaks: tsCheck.strictBreaks,
            },
          }
        : {}),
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
