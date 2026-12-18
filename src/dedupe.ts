// dedupe.ts — exact and possible duplicate detection (plan section 6).
//
// Runs after normalise (so ids a1..aN are final) and before reconstruct.
// Discipline (vision: "flag duplicates ... without ever silently dropping
// data"): an exact duplicate's EXTRA copies are dropped and reported as
// "duplicate of aN"; anything we cannot tell apart is KEPT and flagged, never
// dropped. Ref and ts are the only discriminators the plan allows — two
// alerts that differ in any of direction, amount, balanceAfter, ref or ts
// are different events.

import type { NormalisedAlert } from "./normalise.js";

/** One dropped extra copy, with the source line and the kept alert it copied. */
export type DedupeRemoval = {
  id: string; // the extra's own (now unused) id
  line: number; // its 1-based source line
  duplicateOf: string; // id of the kept alert it duplicates
};

/** A group of alerts nothing distinguishes — all kept, all reported. */
export type PossibleDuplicateGroup = {
  ids: string[]; // in input order
  lines: number[]; // matching source lines, for the report
};

export type DedupeResult = {
  /** Survivors in input order — first occurrence of each equivalence class. */
  kept: NormalisedAlert[];
  /** Extras dropped as exact duplicates, in input order. */
  removed: DedupeRemoval[];
  /** Indistinguishable groups (all kept). Empty when none. */
  possible: PossibleDuplicateGroup[];
};

/** True when two alerts are the same event under the plan's exact-dup rules. */
function sameEvent(a: NormalisedAlert, b: NormalisedAlert): boolean {
  if (
    a.direction !== b.direction ||
    a.amount !== b.amount ||
    a.balanceAfter !== b.balanceAfter ||
    a.acct !== b.acct // different accounts are never compared (plan section 7)
  ) {
    return false;
  }
  if (a.ts !== undefined && b.ts !== undefined && a.ts !== b.ts) {
    return false; // different timestamps: two different events, never merge
  }
  if (a.ref !== undefined && b.ref !== undefined) {
    return a.ref === b.ref; // same ref (and no ts conflict): same event
  }
  if (a.ref === undefined && b.ref === undefined) {
    // No refs: ts is the only remaining discriminator (plan section 6).
    // Both must HAVE a ts for an exact match; if neither has one there is
    // nothing to tell them apart and they are a POSSIBLE duplicate (kept),
    // not an exact one (dropped).
    if (a.ts !== undefined && b.ts !== undefined) return a.ts === b.ts;
    return false;
  }
  return false; // ref on one only: the alerts differ
}

/**
 * Drop exact duplicates, flag possible ones. Pure and deterministic.
 *
 * The extra of an exact pair is the LATER alert (input order): the first
 * occurrence is kept so the cleaned history's first N ids match the input's
 * first N ids wherever no duplicates were seen.
 *
 * Alerts are bucketed by (acct, direction, amount, balanceAfter) — the fields
 * every duplicate rule starts from — so the twin search only scans alerts
 * that could possibly match. The key is collision-free: read from the right,
 * the last three fields are fixed-format (direction, bigint, bigint) and
 * cannot contain "|", so any acct content stays unambiguous.
 */
export function dedupe(alerts: readonly NormalisedAlert[]): DedupeResult {
  const kept: NormalisedAlert[] = [];
  const removed: DedupeRemoval[] = [];
  const possible: PossibleDuplicateGroup[] = [];

  // Bucket key -> the KEPT alerts in that bucket (input order).
  const buckets = new Map<string, NormalisedAlert[]>();
  const bucketKey = (a: NormalisedAlert): string =>
    `${a.acct ?? ""}|${a.direction}|${a.amount}|${a.balanceAfter}`;

  for (const a of alerts) {
    const key = bucketKey(a);
    const bucket = buckets.get(key);
    const twin = bucket?.find((k) => sameEvent(k, a));
    if (twin) {
      removed.push({ id: a.id, line: a.line, duplicateOf: twin.id });
    } else {
      kept.push(a);
      if (bucket) bucket.push(a);
      else buckets.set(key, [a]);
    }
  }

  // Possible duplicates: among the KEPT alerts, nothing distinguishes some
  // groups of two or more. Report them; never drop them.
  for (const bucket of buckets.values()) {
    const bare = bucket.filter((a) => a.ref === undefined && a.ts === undefined);
    if (bare.length >= 2) {
      possible.push({
        ids: bare.map((a) => a.id),
        lines: bare.map((a) => a.line),
      });
    }
  }

  return { kept, removed, possible };
}
