// Probe for issue #29: measure tsx subprocess cold-start wall time,
// in isolation and under concurrent load similar to a parallel vitest run.
import { spawnSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const DEMO = fileURLToPath(new URL("../demo/sample-alerts.txt", import.meta.url));

function once(label) {
  const t0 = performance.now();
  const res = spawnSync(process.execPath, ["--import", "tsx", CLI, DEMO], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 60_000,
  });
  const ms = performance.now() - t0;
  if (res.status !== 0) throw new Error(`${label}: exit ${res.status}: ${res.stderr}`);
  console.log(`${label}: ${ms.toFixed(0)} ms`);
  return ms;
}

// 1. Sequential single spawns (warm OS caches, no contention)
const seq = [];
for (let i = 0; i < 3; i++) seq.push(once(`sequential #${i + 1}`));

// 2. Parallel batch: N concurrent tsx spawns, like vitest running several
//    test files at once, each inside a CLI test.
const N = Number(process.argv[2] ?? 4);
const BATCHES = Number(process.argv[3] ?? 2);
const t0 = performance.now();
for (let b = 0; b < BATCHES; b++) {
  const results = await Promise.all(
    Array.from({ length: N }, (_, i) =>
      new Promise((resolve, reject) => {
        const t = performance.now();
        const child = spawn(
          process.execPath,
          ["--import", "tsx", CLI, DEMO],
          { windowsHide: true },
          );
        let stdout = "", stderr = "";
        child.stdout.on("data", (d) => (stdout += d));
        child.stderr.on("data", (d) => (stderr += d));
        child.on("close", (code) => {
          const ms = performance.now() - t;
          if (code !== 0) reject(new Error(`batch ${b} #${i}: exit ${code}: ${stderr}`));
          else resolve(ms);
        });
      }),
    ),
  );
  console.log(
    `batch ${b} (${N} concurrent): each ${results
      .map((ms) => ms.toFixed(0))
      .join(", ")} ms`,
  );
}
const total = performance.now() - t0;
console.log(`parallel phase total: ${total.toFixed(0)} ms`);
console.log(
  `sequential spawns avg: ${(seq.reduce((a, b) => a + b, 0) / seq.length).toFixed(0)} ms`,
);
