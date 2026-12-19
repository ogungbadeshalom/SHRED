// Probe for issue #56 (BUG A + BUG B). Run: npx tsx repro-tmp/bugs56.mjs
import { runPipeline } from "../src/report.js";

// --- BUG A: 3-alert ts-evidence input (bugs-2's probe shape) ---------------
// Format: CR <amount> <balanceAfter>. up1/up2: 100 -> 600 (CR 500); down:
// 600 -> 100 (DR 500). Input order up2-first makes the deterministic walk
// show [up2, down, up1]; ts evidence picks [up1, down, up2].
const bugA = [
  "CR 500.00 600.00 ts=2026-11-05T10:00:00Z", // up2 — deterministic walk tries it first
  "DR 500.00 100.00 ts=2026-11-04T10:00:00Z", // down
  "CR 500.00 600.00 ts=2026-11-03T10:00:00Z", // up1 — earliest ts
].join("\n");

const a = runPipeline(bugA);
const ambA = a.data.ambiguity[0];
console.log("=== BUG A: status:", a.status, "flags:", a.flags);
console.log(a.report);
console.log("--- amb.timeline ids:", ambA.timeline.map((x) => x.id).join(","));
console.log("--- amb.firstDivergence:", JSON.stringify({
  position: ambA.firstDivergence?.position,
  alertA: ambA.firstDivergence?.alertA.id,
  alertB: ambA.firstDivergence?.alertB.id,
}));
console.log("--- g.timeline ids (DISPLAYED):", a.data.perGroup[0].timeline.map((x) => x.id).join(","));

// --- BUG B: chain of K loop+bridge pairs ------------------------------------
// Node i has balance B=100*i. At B: loop out CR 10i -> B+10i, loop back
// DR 10i -> B, bridge CR 100 -> B+100 (next node). Input order at B: loop
// out, then bridge, so the deterministic walk goes loop-first everywhere —
// the ONLY valid ordering (bridge-first strands that loop; you never come
// back). The DFS has no completion pruning, so it enumerates the whole
// ~2^K alternative tree before proving exhaustion; the 2M-step budget cuts
// with count=1, searchComplete=false, ambiguous=false.
function bugBInput(K) {
  const lines = [];
  for (let i = 1; i <= K; i++) {
    const B = 100 * i;
    const amt = 10 * i;
    lines.push(`CR ${(amt / 100).toFixed(2)} ${((B + amt) / 100).toFixed(2)}`); // loop out
    lines.push(`DR ${(amt / 100).toFixed(2)} ${(B / 100).toFixed(2)}`); // loop back
    if (i < K) lines.push(`CR 1.00 ${((B + 100) / 100).toFixed(2)}`); // bridge
  }
  return lines.join("\n");
}

for (const K of [20, 22, 24]) {
  const t0 = performance.now();
  const b = runPipeline(bugBInput(K));
  const ms = (performance.now() - t0).toFixed(0);
  const amb = b.data.ambiguity[0];
  console.log(
    `=== BUG B K=${K}: status=${b.status} flags=[${b.flags}] kind=${amb.kind} ` +
      `count=${amb.orderingCount} complete=${amb.searchComplete} ambiguous=${amb.ambiguous} ` +
      `proven=${amb.proven} (${ms}ms)`,
  );
  if (K === 22) {
    console.log(b.report.split("\n").slice(0, 8).join("\n"));
    console.log("  ... (timeline rows) ...");
    console.log("  text note present?", b.report.includes("Note:") || b.report.includes("AMBIGUOUS"));
  }
}
