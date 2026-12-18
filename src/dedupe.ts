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

/** One bucket's kept alerts, indexed so a twin lookup never scans. */
type Bucket = {
  /**
   * Kept ref'd alerts by ref. A group's `tsless` slot holds the one kept
   * alert filed with no ts under that ref; `byTs` holds the kept alerts
   * filed WITH a ts. The two slots can coexist only after ts/day carrying
   * enriched a tsless alert (see fileInBucket) — findTwin reads the slot's
   * CURRENT ts, so enrichment cannot make the index propose a wrong twin,
   * and sameEvent confirms every proposal regardless.
   */
  byRef: Map<
    string,
    {
      tsless?: NormalisedAlert; // kept under this ref with no ts (when filed)
      byTs: Map<number, NormalisedAlert>; // kept under this ref with a ts
    }
  >;
  /** Kept ref-less alerts that have a ts, by ts. */
  tsOnly: Map<number, NormalisedAlert>;
  /** Kept alerts with neither ref nor ts, in input order. */
  bare: NormalisedAlert[];
};

/**
 * Drop exact duplicates, flag possible ones. Pure and deterministic.
 *
 * The extra of an exact pair is the LATER alert (input order): the first
 * occurrence is kept so the cleaned history's first N ids match the input's
 * first N ids wherever no duplicates were seen.
 *
 * When an extra is dropped, anything ONLY the extra had is carried over onto
 * the kept survivor (issue #25 bug 2): a ts or day the survivor lacks is
 * written onto it in place, so the cleaned history never loses a timestamp
 * to a merge. The survivor keeps its own id — "duplicate of aN" still names
 * a live alert, and property C's unique-ref history is unchanged.
 *
 * Alerts are bucketed by (acct, direction, amount, balanceAfter) — the fields
 * every duplicate rule starts from — so the twin search only touches alerts
 * that could possibly match. The key is collision-free: read from the right,
 * the last three fields are fixed-format (direction, bigint, bigint) and
 * cannot contain "|", so any acct content stays unambiguous.
 *
 * Within a bucket the kept alerts are indexed by their remaining
 * discriminators (issue #25 bug 1), so each twin lookup is O(1) amortised
 * instead of a scan of the bucket: a ref'd alert is filed under its ref
 * (split by ts), a ref-less alert with ts under its ts, and a bare alert —
 * no ref, no ts — on the bucket's bare list. Bare alerts never match each
 * other exactly (nothing tells them apart), so the bare list exists only for
 * the possible-duplicate report below, and only grows while such a group
 * actually forms. findTwin proposes a candidate from the index; sameEvent —
 * the rule itself — confirms it, so the index can never quietly disagree
 * with the matching rule.
 */
export function dedupe(alerts: readonly NormalisedAlert[]): DedupeResult {
  const kept: NormalisedAlert[] = [];
  const removed: DedupeRemoval[] = [];
  const possible: PossibleDuplicateGroup[] = [];

  // Bucket key -> kept alerts in that bucket, indexed by discriminator.
  const buckets = new Map<string, Bucket>();
  const bucketKey = (a: NormalisedAlert): string =>
    `${a.acct ?? ""}|${a.direction}|${a.amount}|${a.balanceAfter}`;

  for (const a of alerts) {
    const key = bucketKey(a);
    let bucket = buckets.get(key);
    if (bucket === undefined) {
      bucket = { byRef: new Map(), tsOnly: new Map(), bare: [] };
      buckets.set(key, bucket);
    }

    const candidate = findTwin(bucket, a);
    const twin =
      candidate !== undefined && sameEvent(candidate, a) ? candidate : undefined;

    if (twin !== undefined) {
      // Enrich the KEPT survivor with anything only the dropped copy has:
      // ts first, then day. In place — the survivor object is shared by the
      // kept list and the index, so one write updates both.
      if (twin.ts === undefined && a.ts !== undefined) twin.ts = a.ts;
      if (twin.day === undefined && a.day !== undefined) twin.day = a.day;
      removed.push({ id: a.id, line: a.line, duplicateOf: twin.id });
    } else {
      kept.push(a);
      fileInBucket(bucket, a);
    }
  }

  // Possible duplicates: among the KEPT alerts, nothing distinguishes some
  // groups of two or more. Report them; never drop them. Each bucket's bare
  // list is exactly that bucket's kept ref-less ts-less alerts in input
  // order — the same set the old filter collected, accumulated as they kept.
  for (const bucket of buckets.values()) {
    if (bucket.bare.length >= 2) {
      possible.push({
        ids: bucket.bare.map((a) => a.id),
        lines: bucket.bare.map((a) => a.line),
      });
    }
  }

  return { kept, removed, possible };
}

/**
 * Propose a kept twin for `a` from its bucket's index, or undefined.
 *
 * Mirrors sameEvent's branches (sameEvent still confirms every proposal):
 * - ref'd: matches any kept alert under the same ref, EXCEPT a kept alert
 *   with a different ts (ts is compared only when both alerts have it). The
 *   tsless slot is preferred because it was filed first — input order —
 *   which is exactly the twin the old linear scan found.
 * - ref-less with ts: matches a kept ref-less alert with the same ts.
 * - bare: matches nothing; two bare alerts are a POSSIBLE duplicate.
 */
function findTwin(bucket: Bucket, a: NormalisedAlert): NormalisedAlert | undefined {
  if (a.ref !== undefined) {
    const group = bucket.byRef.get(a.ref);
    if (group === undefined) return undefined;
    if (a.ts === undefined) {
      // No ts on this copy: any ts on the kept side is fine.
      return group.tsless ?? firstValue(group.byTs);
    }
    // This copy has a ts: it matches a kept ts-less alert, or the kept
    // alert carrying exactly its ts — never one carrying a different ts.
    const tsless = group.tsless;
    if (tsless !== undefined && (tsless.ts === undefined || tsless.ts === a.ts)) {
      return tsless;
    }
    return group.byTs.get(a.ts);
  }
  if (a.ts !== undefined) {
    return bucket.tsOnly.get(a.ts);
  }
  return undefined; // bare: no exact twin can exist
}

/**
 * File a kept alert into its bucket's index slots.
 *
 * Shape invariant while nothing is enriched: a ref'd alert WITHOUT ts
 * matches every kept alert under that ref — tsless or any byTs entry — so it
 * either becomes the group's single tsless slot or is dropped as a twin. A
 * ref'd alert WITH ts only ever matches a tsless slot (equal ts required),
 * so while a tsless slot has no ts, byTs cannot grow under that ref.
 * ts/day carrying can later give the tsless slot a ts (enrichment); that is
 * why findTwin tests the slot's current ts instead of assuming it empty.
 */
function fileInBucket(bucket: Bucket, a: NormalisedAlert): void {
  if (a.ref !== undefined) {
    let group = bucket.byRef.get(a.ref);
    if (group === undefined) {
      group = { byTs: new Map() };
      bucket.byRef.set(a.ref, group);
    }
    if (a.ts === undefined) {
      group.tsless = a;
    } else {
      group.byTs.set(a.ts, a);
    }
  } else if (a.ts !== undefined) {
    bucket.tsOnly.set(a.ts, a);
  } else {
    bucket.bare.push(a);
  }
}

/** First value of a non-empty map, insertion order (kept alerts' input order). */
function firstValue(m: Map<number, NormalisedAlert>): NormalisedAlert | undefined {
  for (const v of m.values()) return v;
  return undefined;
}
