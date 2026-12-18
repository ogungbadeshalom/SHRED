// demo.ts — runs the CLI pipeline over every demo file (plan section 5.8).
//
// `npm run demo` maps here. Each file's report prints under a banner that
// names the status the file demonstrates, so the Saturday checkpoint
// ("demo files reproduce COMPLETE, AMBIGUOUS, GAPS and INVALID") can be
// judged at a glance. The banner says what the file *targets*; the report
// underneath is always the pipeline's real, unfaked output — where a demo
// depends on an unmerged issue, the note line says so.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parseText } from "./parse.js";
import { normalise } from "./normalise.js";
import { dedupe } from "./dedupe.js";
import { groupByAcct, reconstruct, type ReconstructResult } from "./reconstruct.js";
import { formatNaira } from "./money.js";

const DEMO_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "demo");

type DemoCase = {
  file: string;
  /** What this file is here to demonstrate (the banner). */
  target: string;
  /** Note printed when the target needs an unmerged issue. */
  pendingNote?: string;
};

const DEMOS: DemoCase[] = [
  { file: "sample-alerts.txt", target: "COMPLETE" },
  {
    file: "gaps-alerts.txt",
    target: "GAPS",
    pendingNote: "GAPS segments + net amounts need issue #6 (gap filling) — not merged yet.",
  },
  {
    file: "ambiguous-alerts.txt",
    target: "AMBIGUOUS",
    pendingNote: "AMBIGUOUS ordering counting needs issue #12 (Step 3) — not merged yet.",
  },
  { file: "invalid-alerts.txt", target: "INVALID" },
];

/** Re-run the exact CLI pipeline for one file's text; returns its text report. */
function runPipeline(text: string): string {
  const { alerts: parsed, errors } = parseText(text);
  const { alerts: normalised, problems } = normalise(parsed);
  const dedupeResult = dedupe(normalised);
  const perGroup: ReconstructResult[] = [];
  for (const group of groupByAcct(dedupeResult.kept).values()) {
    perGroup.push(reconstruct(group));
  }

  // Same status logic as cli.ts's buildReport (Steps 1-2 scope): the real
  // statuses (GAPS/AMBIGUOUS) arrive with #6/#12 — never faked here.
  const flags: string[] = [];
  if (dedupeResult.removed.length > 0) flags.push("DUPLICATES");
  if (dedupeResult.possible.length > 0) flags.push("POSSIBLE_DUPLICATE");
  const status = perGroup.every((g) => g.kind === "trail") ? "COMPLETE" : "NO_TRAIL";
  const statusText = flags.length > 0 ? `${status} (${flags.join(", ")})` : status;

  const lines: string[] = [];
  const dropped = problems.length + errors.length;
  lines.push(
    `  Alerts read: ${parsed.length}   Duplicates removed: ${dedupeResult.removed.length}   Dropped: ${dropped}   Status: ${statusText}`,
  );
  for (const p of errors) lines.push(`    line ${p.line}: ${p.code}: ${p.message}`);
  for (const p of problems) lines.push(`    line ${p.line}: ${p.code}: ${p.message}`);
  perGroup.forEach((g, i) => {
    if (g.kind === "no_trail") {
      const label = perGroup.length > 1 ? `Group ${i + 1}: ` : "";
      lines.push(`  ${label}${g.reason}.`);
      return;
    }
    const label = perGroup.length > 1 ? `Timeline ${i + 1}` : "Rebuilt timeline:";
    lines.push(`  ${label}`);
    g.timeline.forEach((a, pos) => {
      lines.push(
        `    ${String(pos + 1).padStart(3)}. ${a.id}  ${a.direction} ${formatNaira(a.amount).padStart(12)}  ${formatNaira(a.balanceBefore)} -> ${formatNaira(a.balanceAfter)}`,
      );
    });
  });
  return lines.join("\n");
}

function main(): void {
  for (const demo of DEMOS) {
    console.log(`=== demo/${demo.file} — target: ${demo.target}`);
    if (demo.pendingNote) console.log(`    note: ${demo.pendingNote}`);
    try {
      console.log(runPipeline(readFileSync(join(DEMO_DIR, demo.file), "utf8")));
    } catch (e) {
      // A missing demo file is a repo bug, not bad user input: say which and
      // keep running the remaining demos.
      console.log(`    cannot read demo file: ${e instanceof Error ? e.message : String(e)}`);
    }
    console.log("");
  }
}

main();
