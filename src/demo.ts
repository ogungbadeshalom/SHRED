// demo.ts — runs the shared pipeline over every demo file (plan section 5.8).
//
// `npm run demo` maps here. Each file's report prints under a banner that
// names the status the file demonstrates, so the Saturday checkpoint
// ("demo files reproduce COMPLETE, AMBIGUOUS, GAPS and INVALID") can be
// judged at a glance. The banner says what the file *targets*; the report
// underneath is always the pipeline's real, unfaked output — where a demo
// depends on an unmerged issue, the note line says so.
//
// Issue #42: the report is src/report.ts's runPipeline — the exact module
// the CLI calls — so the demo can no longer drift from `npx tsx src/cli.ts
// demo/<file>`. tests/demo.test.ts pins the bytes.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { runPipeline } from "./report.js";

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
  // Issue #12 (Step 3) is merged: the ambiguity counter really runs below.
  { file: "ambiguous-alerts.txt", target: "AMBIGUOUS" },
  { file: "invalid-alerts.txt", target: "INVALID" },
];

function main(): void {
  for (const demo of DEMOS) {
    console.log(`=== demo/${demo.file} — target: ${demo.target}`);
    if (demo.pendingNote) console.log(`    note: ${demo.pendingNote}`);
    try {
      const { report } = runPipeline(readFileSync(join(DEMO_DIR, demo.file), "utf8"));
      console.log(report);
    } catch (e) {
      // A missing demo file is a repo bug, not bad user input: say which and
      // keep running the remaining demos.
      console.log(`    cannot read demo file: ${e instanceof Error ? e.message : String(e)}`);
    }
    console.log("");
  }
}

main();
