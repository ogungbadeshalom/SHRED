// Runs the real vitest suite (as `npm test` does) and extracts per-test
// durations for tests/cli.test.ts from the JSON reporter output.
// Usage: node repro-tmp/suite-run.mjs <runIndex>
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const runIndex = process.argv[2] ?? "0";
const res = spawnSync("npx", ["vitest", "run", "--reporter=json", "--reporter=default"], {
  encoding: "utf8",
  shell: true,
  windowsHide: true,
  timeout: 600_000,
});
const out = res.stdout ?? "";
const err = res.stderr ?? "";
writeFileSync(`repro-tmp/run-${runIndex}.json`, out);
writeFileSync(`repro-tmp/run-${runIndex}.stderr.log`, err);

// JSON reporter output: the JSON blob is on its own lines; find the line starting with { and ending with }
const start = out.indexOf('{"numTotalTestSuites"');
if (start === -1) {
  console.log(`run ${runIndex}: NO JSON FOUND exit=${res.status}`);
  console.log(err.slice(-2000));
  process.exit(2);
}
const end = out.lastIndexOf("}");
const blob = out.slice(start, end + 1);
const data = JSON.parse(blob);
const failures = data.testResults.flatMap((tr) =>
  (tr.assertionResults ?? [])
    .filter((a) => a.status === "failed")
    .map((a) => `${tr.name}: ${a.fullName} (${a.duration}ms)`),
);
const cliTests = data.testResults
  .filter((tr) => tr.name.includes("cli.test"))
  .flatMap((tr) => (tr.assertionResults ?? []).map((a) => ({ name: a.fullName, ms: a.duration })));
const top = [...cliTests].sort((a, b) => b.ms - a.ms).slice(0, 6);
console.log(
  `run ${runIndex}: exit=${res.status} total=${data.startTime ? "" : ""}` +
    ` suites=${data.numTotalTestSuites} tests=${data.numTotalTests} ` +
    `failed=${data.numFailedTests} passed=${data.numPassedTests}`,
);
for (const t of top) console.log(`  ${t.ms}ms  ${t.name}`);
if (failures.length) {
  console.log(`  FAILURES:`);
  for (const f of failures) console.log(`    ${f}`);
}
