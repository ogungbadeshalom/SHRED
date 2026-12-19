import { describe, it, expect } from "vitest";
import { runPipeline } from "../src/report.js";

// Issue #42: one pipeline + report for the CLI and the demo runner. Every
// behaviour asserted here is byte-identical to what `npx tsx src/cli.ts -`
// prints for the same input (pinned against the real CLI before extraction).
//
// Issue #6 adds the GAPS shape: Segment lines with balances alternating with
// GAP lines carrying the net movement, ORDER_UNKNOWN when ts/day cannot
// prove the segment order, and the headline priority
// INVALID > GAPS > AMBIGUOUS > COMPLETE with every flag shown.
describe("runPipeline — shared pipeline + report (issue #42)", () => {
  it("prints the full CLI report shape for a COMPLETE run", () => {
    const { report } = runPipeline("CR 100.00 200.00\nDR 40.00 160.00\n");
    // Byte-exact against the CLI's output for the same input (probed before
    // the extraction); pins the header, the blank line and the label colon.
    expect(report).toBe(
      [
        "Shred report",
        "  Alerts read: 2   Duplicates removed: 0   Dropped: 0   Status: COMPLETE",
        "",
        "  Rebuilt timeline:",
        "      1. a1  CR       100.00  100.00 -> 200.00",
        "      2. a2  DR        40.00  200.00 -> 160.00",
      ].join("\n"),
    );
  });

  it("appends the (ts) marker to timestamped alerts", () => {
    const { report } = runPipeline(
      "CR 100.00 200.00 ts=2026-11-03T10:00:00Z\nDR 40.00 160.00 ts=2026-11-04T10:00:00Z\n",
    );
    expect(report).toContain("  (ts)");
  });

  it("prints the START_UNKNOWN circuit note", () => {
    // A closed circuit: the starting balance is unknowable from the data.
    const { report } = runPipeline("CR 100.00 200.00\nDR 100.00 100.00\n");
    expect(report).toContain(
      "Note: circuit — the starting balance is unknowable from the data (START_UNKNOWN).",
    );
  });

  it("lists exact duplicates with their section header and flags DUPLICATES", () => {
    const { report } = runPipeline("CR 100.00 200.00 ref=R1\nCR 100.00 200.00 ref=R1\n");
    expect(report).toContain("Exact duplicates (extras dropped, first copy kept):");
    expect(report).toContain("duplicate of a1");
    expect(report).toContain("(DUPLICATES)");
  });

  it("lists parse problems under their section header and reports INVALID", () => {
    const { report } = runPipeline("garbage one\nCR 100.00 200.00\n");
    expect(report).toContain("Input problems (these lines were skipped):");
    expect(report).toContain("line 1");
    expect(report).toContain("Status: INVALID");
    expect(report).not.toContain("COMPLETE");
  });

  it("warns about coarse day keys without a year and resolves them with one", () => {
    const text = "CR 100.00 200.00 date=11-03\nCR 50.00 250.00 date=11-04\n";
    const withoutYear = runPipeline(text);
    expect(withoutYear.report).toContain("(day 11-03)");
    expect(withoutYear.report).toContain(
      "Warning: dates are day-of-year coarse (no year given). Use --year YYYY to resolve them to real dates.",
    );
    const withYear = runPipeline(text, { year: 2026 });
    expect(withYear.report).toContain("(day 2026-11-03)");
    expect(withYear.report).not.toContain("Warning: dates are day-of-year coarse");
  });
});

describe("runPipeline — gap report shape (issue #6)", () => {
  it("renders Segment lines with balances alternating with GAP lines with net movement", () => {
    // The gaps demo shape: one middle alert deleted, no ts/day.
    const { report, status, flags } = runPipeline(
      [
        "CR 6100.00 16600.00",
        "DR 2000.00 13000.00",
        "CR 5000.00 15000.00",
        "DR 1250.00 15350.00",
        "CR 500.00 13500.00",
      ].join("\n"),
    );
    expect(status).toBe("GAPS");
    expect(flags).toContain("ORDER_UNKNOWN");
    expect(report).toContain("Status: GAPS (ORDER_UNKNOWN)");
    expect(report).toContain("Segment 1 (3 alerts): balance 10,000.00 -> 13,500.00");
    expect(report).toContain("GAP: missing alerts, net DR 3,000.00 (13,500.00 -> 10,500.00)");
    expect(report).toContain("Segment 2 (2 alerts): balance 10,500.00 -> 15,350.00");
    // The order is a flagged best guess without ts/day evidence.
    expect(report).toContain("best guess");
    // The rebuilt timeline still lists every real alert.
    expect(report).toContain("Rebuilt timeline");
    expect(report).toContain("a1");
    expect(report).toContain("a5");
  });

  it("labels a rising gap as net CR", () => {
    // Missing alert was a credit: the balance RISES across the gap.
    // Kept: 500 -> 900 (CR 400) and 1100 -> 1300 (CR 200); the hole jumps
    // 900 -> 1100, net CR 200.
    const { report } = runPipeline("CR 400.00 900.00\nCR 200.00 1300.00\n");
    expect(report).toContain("GAP: missing alerts, net CR 200.00 (900.00 -> 1,100.00)");
  });

  it("keeps GAPS out of a clean run's report", () => {
    const { report } = runPipeline("CR 100.00 200.00\nDR 50.00 150.00\n");
    expect(report).toContain("Status: COMPLETE");
    expect(report).not.toContain("GAP:");
  });
});
