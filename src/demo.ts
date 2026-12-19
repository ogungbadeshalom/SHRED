// demo.ts — runs the shared pipeline over every demo file (plan section 5.8).
//
// `npm run demo` maps here. Each file's report prints under a banner that
// names the status the file demonstrates, so the Saturday checkpoint
// ("demo files reproduce COMPLETE, AMBIGUOUS, GAPS and INVALID") can be
// judged at a glance. The banner says what the file *targets*; the report
// underneath is always the pipeline's real, unfaked output.
//
// Issues #42 and #6: the report is src/report.ts's runPipeline — the exact
// module the CLI calls — so the demo can no longer drift from
// `npx tsx src/cli.ts demo/<file>`. The GAPS demo now shows real segments
// and GAP lines from gap filling. tests/demo.test.ts pins the bytes.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { runPipeline } from "./report.js";
import { loadProfile } from "./profile.js";

const DEMO_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "demo");
const PROFILE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "profiles");

type DemoCase = {
  file: string;
  /** What this file is here to demonstrate (the banner). */
  target: string;
  /** Note printed when the target needs an unmerged issue. */
  pendingNote?: string;
  /** Issue #47: parse this file through a JSON regex profile, not plain. */
  profileFile?: string;
};

const DEMOS: DemoCase[] = [
  { file: "sample-alerts.txt", target: "COMPLETE" },
  // Issue #6 (Step 4) merged: the GAPS demo now reports segments + gaps.
  { file: "gaps-alerts.txt", target: "GAPS" },
  // Issue #12 (Step 3) merged: the ambiguity counter really runs below.
  { file: "ambiguous-alerts.txt", target: "AMBIGUOUS" },
  { file: "invalid-alerts.txt", target: "INVALID" },
  // Issue #47: the README documents the profile format as a headline
  // feature — the demo must show it. The report is still the real
  // runPipeline output, only parsed through the ExampleBank profile.
  {
    file: "sample-alerts-profile.txt",
    target: "COMPLETE (profile format)",
    profileFile: join(PROFILE_DIR, "examplebank.json"),
  },
];

function main(): void {
  for (const demo of DEMOS) {
    console.log(`=== demo/${demo.file} — target: ${demo.target}`);
    if (demo.pendingNote) console.log(`    note: ${demo.pendingNote}`);
    try {
      let profile;
      if (demo.profileFile !== undefined) {
        const loaded = loadProfile(readFileSync(demo.profileFile, "utf8"));
        if (!loaded.ok) {
          console.log(`    bad demo profile: ${loaded.message}`);
          continue;
        }
        profile = loaded.profile;
      }
      const text = readFileSync(join(DEMO_DIR, demo.file), "utf8");
      const { report } = profile === undefined
        ? runPipeline(text)
        : runPipeline(text, { profile });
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
