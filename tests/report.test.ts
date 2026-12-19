import { describe, it, expect } from "vitest";
import { runPipeline, buildJsonReport } from "../src/report.js";
import type { AmbiguityCounted } from "../src/ambiguity.js";
import type { Profile } from "../src/profile.js";

// Issue #13's named cases live here (the pipeline/report level): the Step 5
// timestamp cross-check ("timestamps conflict with the balance chain") and
// the untagged-accounts flag ("without tags the result is flagged, not
// silently merged"). The no-year warning named case already lives below.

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

  it("warns about coarse days even when the group has no trail (issue #49)", () => {
    // Two disconnected chains: the group is no_trail (GAPS), but the data
    // still HAS coarse dates and still got no year — the honesty warnings
    // are about the data, not about whether a trail was found.
    const text = "CR 100.00 500.00 date=12-30 acct=x\nCR 100.00 700.00 date=01-05 acct=x\n";
    const { report, warnings } = runPipeline(text);
    expect(report).toContain("Status: GAPS"); // the group indeed has no trail
    expect(warnings).toContainEqual(
      "Warning: dates are day-of-year coarse (no year given). Use --year YYYY to resolve them to real dates.",
    );
    // Two distinct coarse keys: the year-end crossing warning fires too.
    expect(warnings).toContainEqual(
      "Warning: the span could cross a year end; coarse day-of-year keys cannot rule that out.",
    );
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

  it("numbers displayed segments consecutively when empty segments are skipped (issue #64)", () => {
    // A proper trail (100 -> 200) plus a balanced circuit (500 -> 600 -> 500):
    // two components, so fillGaps chains them with opposed dummy edges and the
    // walk opens on a dummy edge — an EMPTY leading segment. The header counts
    // real segments (2), and the listing must number the displayed ones 1..2;
    // numbering by array index printed "Segment 2" then "Segment 3" with no
    // Segment 1 anywhere.
    const { report, status } = runPipeline(
      [
        "CR 100.00 200.00",
        "CR 100.00 600.00",
        "DR 100.00 500.00",
      ].join("\n"),
    );
    expect(status).toBe("GAPS");
    expect(report).toContain("Segments (2 segments):");
    expect(report).toContain("GAP: missing alerts, net CR 400.00 (100.00 -> 500.00)");
    expect(report).toContain("Segment 1 (2 alerts): balance 500.00 -> 500.00");
    expect(report).toContain("GAP: missing alerts, net DR 400.00 (500.00 -> 100.00)");
    expect(report).toContain("Segment 2 (1 alert): balance 100.00 -> 200.00");
    // Numbering stays consecutive: a skipped-in-display empty segment must
    // not leave a hole in the Segment numbers.
    expect(report).not.toContain("Segment 3");
  });

  it("keeps GAPS out of a clean run's report", () => {
    const { report } = runPipeline("CR 100.00 200.00\nDR 50.00 150.00\n");
    expect(report).toContain("Status: COMPLETE");
    expect(report).not.toContain("GAP:");
  });

  it("dedupes repeated flags on the status line (issue #66)", () => {
    // Two gappy groups (each an unconnected pair under its own acct tag), both
    // raising ORDER_UNKNOWN. Each group's own flags are real, but the status
    // line lists every group's flags — the same flag twice is noise, and plan
    // section 8's status set has no notion of "two ORDER_UNKNOWNs".
    const { report, status, flags } = runPipeline(
      [
        "CR 10.00 100.50 acct=1111", // 100.50 -> 110.50, disconnected
        "CR 10.00 120.50 acct=1111", //   from the next: GAPS, ORDER_UNKNOWN
        "CR 10.00 100.50 acct=2222", // same shape in the second account
        "CR 10.00 120.50 acct=2222",
      ].join("\n"),
    );
    expect(status).toBe("GAPS");
    // The flag set itself has each flag exactly once.
    expect(flags).toEqual(["ORDER_UNKNOWN"]);
    // And the printed status line does not repeat it.
    expect(report).toContain("Status: GAPS (ORDER_UNKNOWN)");
    expect(report).not.toContain("ORDER_UNKNOWN, ORDER_UNKNOWN");
    // Both groups are still shown with their segments.
    expect(report).toContain("Segments 1");
    expect(report).toContain("Segments 2");
  });
});

describe("runPipeline — Step 5 timestamp cross-check (issue #13)", () => {
  // Named case, plan section 9: "timestamps conflict with the balance chain".
  // Balance chain: 100 -> 200 -> 300 -> 150 (a1, a2, a3). The ts order is
  // [a3 (11:00), a1 (12:00), a2 (13:00)]: a3 lands at 150 but a1 starts at
  // 100 — a step the ts claims and the chain cannot explain.
  const CONFLICT =
    "CR 100.00 200.00 ts=2026-11-03T12:00:00Z\nCR 100.00 300.00 ts=2026-11-03T13:00:00Z\nDR 150.00 150.00 ts=2026-11-03T11:00:00Z\n";

  it("named case: flags TIMESTAMP_CONFLICT and shows BOTH orderings", () => {
    const { report, status, flags } = runPipeline(CONFLICT);
    expect(flags).toContain("TIMESTAMP_CONFLICT");
    // The conflict rides under the headline: the chain is complete, so the
    // status stays COMPLETE (plan section 8 — flags do not outrank it).
    expect(status).toBe("COMPLETE");
    expect(report).toContain("Status: COMPLETE (TIMESTAMP_CONFLICT)");
    // Both orderings, neither hidden: the balance chain AND the ts order.
    expect(report).toContain("Balance-chain order");
    expect(report).toContain("Timestamp order");
    // Every alert appears in BOTH order listings.
    for (const id of ["a1", "a2", "a3"]) {
      expect(report.match(new RegExp(id, "g"))?.length).toBeGreaterThanOrEqual(2);
    }
  });

  it("marks the break position in the timestamp order", () => {
    const report = runPipeline(CONFLICT).report;
    expect(report).toContain("Timestamp order");
    // The ts order is [a3, a1, a2]; a3 lands at 150 but a1 starts at 100 —
    // the break sits right after the first ts-order alert (position 1).
    expect(report).toMatch(
      /Timestamp order[\s\S]*?ts order breaks the chain after this alert \(position 1\)/,
    );
    // And the balance-chain section lists the chain order first: a1, a2, a3.
    const chainSection = report.split("Balance-chain order")[1]!.split("Timestamp order")[0]!;
    expect(chainSection.indexOf("a1")).toBeLessThan(chainSection.indexOf("a2"));
    expect(chainSection.indexOf("a2")).toBeLessThan(chainSection.indexOf("a3"));
  });

  it("shows no cross-check section and no flag when the ts order agrees", () => {
    // Two-chain with ts agreeing: a1 (ts 10:00) then a2 (ts 11:00).
    const { report, flags, status } = runPipeline(
      "CR 100.00 200.00 ts=2026-11-03T10:00:00Z\nDR 40.00 160.00 ts=2026-11-03T11:00:00Z\n",
    );
    expect(flags).not.toContain("TIMESTAMP_CONFLICT");
    expect(status).toBe("COMPLETE");
    expect(report).not.toContain("Timestamp order");
    // The rebuilt timeline IS the ts order.
    const rows = report
      .split("\n")
      .filter((l) => /^\s+\d+\.\s+a\d+/.test(l))
      .map((l) => l.trim());
    expect(rows[0]).toContain("a1");
    expect(rows[1]).toContain("a2");
  });

  it("never fires the flag when every alert shares one ts (tie artifacts are not claims)", () => {
    // Chain 100 -> 200 -> 300 plus a parallel edge, all ts 10:00. The tie
    // pass cannot chain the parallel pair; the break it leaves is between
    // EQUAL ts — a tie-break artifact, not a timestamp claim.
    const { flags, report } = runPipeline(
      "CR 100.00 200.00 ts=2026-11-03T10:00:00Z\nCR 100.00 200.00 ts=2026-11-03T10:00:00Z\nCR 100.00 300.00 ts=2026-11-03T10:00:00Z\n",
    );
    expect(flags).not.toContain("TIMESTAMP_CONFLICT");
    expect(report).not.toContain("Timestamp order");
  });

  it("skips the cross-check when some alerts lack ts (mixed keys are incomparable)", () => {
    const { flags, report } = runPipeline(
      "CR 100.00 200.00 ts=2026-11-03T10:00:00Z\nDR 100.00 100.00\n",
    );
    expect(flags).not.toContain("TIMESTAMP_CONFLICT");
    expect(report).not.toContain("Timestamp order");
  });

  it("does not cross-check a segments (gappy) group: a ts break over a gap is a gap", () => {
    // Gappy input where every alert HAS a ts: Step 4 owns ts usage there
    // (ORDER_UNKNOWN proven-order logic), Step 5 adds no conflict flag.
    const { flags } = runPipeline(
      "CR 100.00 200.00 ts=2026-11-03T10:00:00Z\nCR 500.00 700.00 ts=2026-11-03T11:00:00Z\n",
    );
    expect(flags).not.toContain("TIMESTAMP_CONFLICT");
  });
});

describe("runPipeline — untagged-accounts flag (issue #13)", () => {
  it("named case: a run mixing tagged and untagged alerts flags UNTAGGED_ACCOUNTS", () => {
    const { report, status, flags } = runPipeline(
      "CR 100.00 200.00 acct=1111\nCR 50.00 250.00\n",
    );
    expect(flags).toContain("UNTAGGED_ACCOUNTS");
    expect(report).toContain("Status: COMPLETE (UNTAGGED_ACCOUNTS)");
    // The groups stay separate (never merged) AND the guess is flagged.
    expect(report).toContain("Timeline 1");
    expect(report).toContain("Timeline 2");
    expect(report).toContain(
      "Note: this group has no acct tag while other alerts carry one (UNTAGGED_ACCOUNTS) — treating it as its own account is a guess, not proven by the data.",
    );
  });

  it("does not flag when no alert carries an acct tag", () => {
    const { flags } = runPipeline("CR 100.00 200.00\nDR 40.00 160.00\n");
    expect(flags).not.toContain("UNTAGGED_ACCOUNTS");
  });

  it("does not flag when every alert carries an acct tag", () => {
    const { flags, report } = runPipeline(
      "CR 100.00 200.00 acct=1111\nDR 40.00 160.00 acct=1111\nCR 100.00 300.00 acct=2222\nDR 50.00 250.00 acct=2222\n",
    );
    expect(flags).not.toContain("UNTAGGED_ACCOUNTS");
    // Tagged groups are still separated without the flag (existing behaviour).
    expect(report).toContain("Timeline 1");
    expect(report).toContain("Timeline 2");
  });

  it("flags the untagged note under a segments (gappy) untagged group too", () => {
    // Untagged group with a gap, plus a tagged group elsewhere.
    const { report, flags } = runPipeline(
      "CR 100.00 200.00\nCR 500.00 700.00\nCR 10.00 110.00 acct=1111\n",
    );
    expect(flags).toContain("UNTAGGED_ACCOUNTS");
    expect(report).toContain("UNTAGGED_ACCOUNTS");
    // The untagged group is the segments one; the note must still appear.
    expect(report).toContain("this group has no acct tag");
  });
});

describe("runPipeline — flag coverage guard (issue #13)", () => {
  // Plan section 8's status set: every flag must be produced by at least one
  // test in the suite. These inputs each raise one flag; the assertion keeps
  // the guard honest even if a wording elsewhere drifts.
  it("produces every status-set flag: DUPLICATES, POSSIBLE_DUPLICATE, START_UNKNOWN, ORDER_UNKNOWN, TIMESTAMP_CONFLICT, UNTAGGED_ACCOUNTS", () => {
    const cases: Array<[string, string, string[]]> = [
      [
        "DUPLICATES",
        "CR 100.00 200.00 ref=R1\nCR 100.00 200.00 ref=R1\n",
        ["DUPLICATES"],
      ],
      [
        "POSSIBLE_DUPLICATE",
        "CR 100.00 200.00\nCR 100.00 200.00\n",
        ["POSSIBLE_DUPLICATE"],
      ],
      [
        "START_UNKNOWN",
        "CR 100.00 200.00\nDR 100.00 100.00\n",
        ["START_UNKNOWN"],
      ],
      [
        "ORDER_UNKNOWN",
        "CR 6100.00 16600.00\nDR 2000.00 13000.00\nCR 5000.00 15000.00\nDR 1250.00 15350.00\nCR 500.00 13500.00\n",
        ["ORDER_UNKNOWN"],
      ],
      [
        "TIMESTAMP_CONFLICT",
        "CR 100.00 200.00 ts=2026-11-03T12:00:00Z\nCR 100.00 300.00 ts=2026-11-03T13:00:00Z\nDR 150.00 150.00 ts=2026-11-03T11:00:00Z\n",
        ["TIMESTAMP_CONFLICT"],
      ],
      [
        "UNTAGGED_ACCOUNTS",
        "CR 100.00 200.00 acct=1111\nCR 50.00 250.00\n",
        ["UNTAGGED_ACCOUNTS"],
      ],
    ];
    for (const [name, input, want] of cases) {
      const { flags } = runPipeline(input);
      for (const f of want) {
        expect(flags, `${name} must be produced by this input`).toContain(f);
      }
    }
  });
});

describe("runPipeline — report honesty for ambiguity results (issue #56)", () => {
  it("BUG A: displays the evidence-chosen timeline the divergence note describes", () => {
    // up1/up2 share balances 100->600 (CR 500 each); down returns 600->100.
    // Input order puts the LATE-ts up first, so reconstruct's deterministic
    // walk shows [up2, down, up1] — but ts evidence picks [up1, down, up2]
    // as amb.timeline, and the divergence note describes THAT ordering.
    // The report must display the same ordering the note describes.
    const text = [
      "CR 500.00 600.00 ts=2026-11-05T10:00:00Z", // up2
      "DR 500.00 100.00 ts=2026-11-04T10:00:00Z", // down
      "CR 500.00 600.00 ts=2026-11-03T10:00:00Z", // up1
    ].join("\n");
    const { report, data } = runPipeline(text);
    const amb = data.ambiguity[0] as AmbiguityCounted;
    expect(amb.kind).toBe("counted");
    expect(amb.ambiguous).toBe(true);
    expect(amb.evidence).toEqual({ kind: "ts" });
    expect(amb.firstDivergence).toBeDefined();

    // The alert ids in the order the report displays them.
    const rowIds = report
      .split("\n")
      .map((l) => /^\s+\d+\. (a\d+)\s/.exec(l)?.[1])
      .filter((s): s is string => s !== undefined);
    // The displayed timeline IS the ambiguity result's timeline (issue #40:
    // the note must describe the timeline that is shown).
    expect(rowIds).toEqual(amb.timeline.map((a) => a.id));
    // And the divergence note's alertA is the alert at that displayed position.
    expect(rowIds[amb.firstDivergence!.position]).toBe(amb.firstDivergence!.alertA.id);

    // --json must not contradict the text report either.
    const json = JSON.parse(
      buildJsonReport(data, "AMBIGUOUS", [], []),
    ) as { timelines: { alerts: { id: string }[] }[] };
    expect(json.timelines[0]!.alerts.map((a) => a.id)).toEqual(
      amb.timeline.map((a) => a.id),
    );
  });

  it("displays the day-evidence-selected ordering too (proven=true via day)", () => {
    // Same shape, day evidence instead of ts: input order up2-first, day
    // keys pick [up1, down, up2]. The displayed rows must match the proven
    // ordering (criterion 3: whenever proven=true via day/ts evidence).
    const text = [
      "CR 500.00 600.00 date=11-05", // up2 — latest day
      "DR 500.00 100.00 date=11-04", // down
      "CR 500.00 600.00 date=11-03", // up1 — earliest day
    ].join("\n");
    const { report, data } = runPipeline(text);
    const amb = data.ambiguity[0] as AmbiguityCounted;
    expect(amb.kind).toBe("counted");
    expect(amb.ambiguous).toBe(true);
    expect(amb.proven).toBe(true);
    expect(amb.evidence).toEqual({ kind: "day" });
    const rowIds = report
      .split("\n")
      .map((l) => /^\s+\d+\. (a\d+)\s/.exec(l)?.[1])
      .filter((s): s is string => s !== undefined);
    expect(rowIds).toEqual(amb.timeline.map((a) => a.id));
    expect(rowIds[0]).toBe("a3"); // up1, the earliest day, is displayed first
  });

  it("BUG B: says the count is incomplete when the budget cut at one ordering", () => {
    // Chain of K loop+bridge pairs: at balance B the loop (out and back,
    // amount 7i) and the bridge to the next node (amount 1.00). Taking the
    // bridge before the loop strands the loop (nothing returns to B), so
    // exactly ONE valid ordering exists — but the DFS has no completion
    // pruning, so it grinds through the dead alternatives until the 2M-step
    // budget cuts: count=1, searchComplete=false, not proven. The text
    // report must carry a note saying so (the JSON already exposes
    // searchComplete:false); today it prints nothing and headlines COMPLETE.
    const K = 22;
    const lines: string[] = [];
    for (let i = 1; i <= K; i++) {
      const B = 100 * i; // kobo
      const amt = 7 * i; // never 100 kobo, so no accidental duplicates
      lines.push(`CR ${(amt / 100).toFixed(2)} ${((B + amt) / 100).toFixed(2)}`);
      lines.push(`DR ${(amt / 100).toFixed(2)} ${(B / 100).toFixed(2)}`);
      if (i < K) lines.push(`CR 1.00 ${((B + 100) / 100).toFixed(2)}`);
    }
    const { report, status, data } = runPipeline(lines.join("\n"));
    const amb = data.ambiguity[0] as AmbiguityCounted;
    expect(amb.kind).toBe("counted");
    expect(amb.ambiguous).toBe(false);
    expect(amb.orderingCount).toBe(1);
    expect(amb.searchComplete).toBe(false); // the budget cut before exhaustion
    expect(amb.proven).toBe(false);
    expect(status).toBe("COMPLETE"); // one ordering exists; the honest case
    // The text report must say the count was not completed (currently it
    // prints nothing between the timeline and the end of the report).
    expect(report).toContain("search");
    expect(report).toContain("not proven");
  });
});

describe("runPipeline — multi-group labelling (issue #50 gap 2)", () => {
  it("a two-group run where group 1 is ambiguous says 'Timeline 1, position N'", () => {
    // Group 1 (acct=a): the two-valid-orderings circuit. Group 2 (acct=b): a
    // clean chain, so the divergence line must carry the multi-group
    // "Timeline 1, position" prefix, not the bare single-group form.
    const text = [
      "CR 500.00 600.00 ref=UP1 acct=a",
      "DR 500.00 100.00 ref=DOWN acct=a",
      "CR 500.00 600.00 ref=UP2 acct=a",
      "CR 100.00 200.00 acct=b",
      "DR 40.00 160.00 acct=b",
    ].join("\n");
    const { report, status } = runPipeline(text);
    expect(status).toBe("AMBIGUOUS");
    expect(report).toMatch(/Timeline 1, position \d+ — a1 vs a3/);
    // Group 2 still gets its own labelled timeline.
    expect(report).toContain("Timeline 2");
  });

  it("two trail groups get 'Timeline 1'/'Timeline 2'; one group keeps 'Rebuilt timeline'", () => {
    const two = runPipeline(
      "CR 100.00 200.00 acct=1111\nDR 40.00 160.00 acct=1111\nCR 10.00 60.00 acct=2222\nDR 5.00 55.00 acct=2222\n",
    );
    expect(two.report).toContain("Timeline 1");
    expect(two.report).toContain("Timeline 2");
    expect(two.report).not.toContain("Rebuilt timeline");

    const one = runPipeline("CR 100.00 200.00\nDR 40.00 160.00\n");
    expect(one.report).toContain("Rebuilt timeline");
    expect(one.report).not.toContain("Timeline 1");
  });
});

describe("runPipeline — unit-level option and edge-input pins (issue #50 gap 3)", () => {
  // A minimal valid profile object: one regex, three required groups.
  const tinyProfile: Profile = {
    name: "Tiny",
    pattern: "^(?<direction>IN|OUT) (?<amount>[0-9.]+) -> (?<balance>[0-9.]+)$",
    flags: "",
    directionWords: { IN: "CR", OUT: "DR" },
  };

  it("runPipeline accepts a profile object and reports the parsed alerts", () => {
    const { report, status, data } = runPipeline(
      "IN 100.00 -> 200.00\nOUT 40.00 -> 160.00\n",
      { profile: tinyProfile },
    );
    expect(status).toBe("COMPLETE");
    expect(data.alertsRead).toBe(2);
    expect(report).toContain("Status: COMPLETE");
    expect(report).toContain("1. a1  CR       100.00  100.00 -> 200.00");
    expect(report).toContain("2. a2  DR        40.00  200.00 -> 160.00");
  });

  it("a line that does not match the profile becomes a parse problem, not a crash", () => {
    const { report, status, data } = runPipeline(
      "IN 100.00 -> 200.00\ncompletely unrelated line\n",
      { profile: tinyProfile },
    );
    expect(status).toBe("INVALID");
    expect(data.parseProblems).toHaveLength(1);
    expect(data.parseProblems[0]!.code).toBe("PROFILE_NO_MATCH");
    expect(report).toContain("line 2");
    expect(report).toContain("does not match profile");
  });

  it("allowOverdraft: true keeps a NEGATIVE_BALANCE alert; the default drops it and reports INVALID", () => {
    const text = "CR 100.00 50.00\n"; // before would be -50.00
    const strict = runPipeline(text);
    expect(strict.status).toBe("INVALID");
    expect(strict.data.normaliseProblems[0]!.code).toBe("NEGATIVE_BALANCE");
    // alertsRead counts lines read; the alert was dropped, so no timeline.
    expect(strict.data.alertsRead).toBe(1);
    expect(strict.report).toContain("Balance problems (these alerts were skipped):");
    expect(strict.report).not.toContain("Rebuilt timeline");

    const lenient = runPipeline(text, { allowOverdraft: true });
    expect(lenient.status).toBe("COMPLETE"); // a single edge always chains
    expect(lenient.data.normaliseProblems).toHaveLength(0);
    expect(lenient.report).toContain("1. a1  CR       100.00  -50.00 -> 50.00");
  });

  it("empty input: a well-formed report, COMPLETE, no timeline block", () => {
    const { report, status, warnings, data } = runPipeline("");
    expect(status).toBe("COMPLETE");
    expect(data.alertsRead).toBe(0);
    expect(warnings).toEqual([]);
    // Probed: with zero surviving alerts there is no "Rebuilt timeline:"
    // block at all — the headline is the whole report.
    expect(report).toBe(
      [
        "Shred report",
        "  Alerts read: 0   Duplicates removed: 0   Dropped: 0   Status: COMPLETE",
      ].join("\n"),
    );
  });

  it("all-alerts-dropped input: INVALID with the status line present, no crash", () => {
    const { report, status, data } = runPipeline("garbage one\n%%% CR CR\n");
    expect(status).toBe("INVALID");
    expect(data.alertsRead).toBe(0);
    expect(data.parseProblems).toHaveLength(2);
    // The headline still composes with zero surviving alerts.
    expect(report).toContain("Status: INVALID");
    expect(report).toContain("Dropped: 2");
  });
});
