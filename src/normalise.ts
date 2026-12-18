// normalise.ts — derive balanceBefore, validate balances, finalise ids.
//
// Sits between parse.ts and reconstruct.ts (plan section 5.3). parse.ts
// never throws and returns per-line problems; normalise keeps that contract:
// an alert whose derived balanceBefore is negative is a typed problem with
// the source line number, not an exception — unless --allow-overdraft says
// overdrafts are expected and the alert stays.

import type { ParsedAlert } from "./parse.js";
import { formatNaira } from "./money.js";

/** An alert ready for reconstruction: ParsedAlert + the derived start balance. */
export type NormalisedAlert = ParsedAlert & {
  balanceBefore: bigint; // kobo; = balanceAfter - signed
};

/** One normalisation problem, with the alert's source line. */
export type NormaliseProblem = {
  line: number; // 1-based source line
  code: "NEGATIVE_BALANCE";
  message: string;
};

export type NormaliseOptions = {
  /** --allow-overdraft: keep alerts that would push the balance below zero. */
  allowOverdraft?: boolean;
};

export type NormaliseResult = {
  alerts: NormalisedAlert[];
  problems: NormaliseProblem[];
};

/**
 * Derive balanceBefore for every alert, drop invalid ones as typed problems,
 * and re-assign ids (a1, a2, ...) over the survivors in input order.
 *
 * signed = CR ? +amount : -amount, so balanceBefore = balanceAfter - signed
 * is the balance the account held *before* this alert fired. It must never
 * be negative: a bank alert printing balance 25,000.00 after a DR 30,000.00
 * is inconsistent data, not an overdraft we invent.
 *
 * Never throws (plan rule 5).
 */
export function normalise(
  alerts: readonly ParsedAlert[],
  options: NormaliseOptions = {},
): NormaliseResult {
  const allowOverdraft = options.allowOverdraft === true;
  const out: NormalisedAlert[] = [];
  const problems: NormaliseProblem[] = [];

  for (const a of alerts) {
    // signed is defined by the plan (section 3): direction decides the sign.
    const signed = a.direction === "CR" ? a.amount : -a.amount;
    const balanceBefore = a.balanceAfter - signed;

    if (balanceBefore < 0n && !allowOverdraft) {
      problems.push({
        line: a.line,
        code: "NEGATIVE_BALANCE",
        message: `line ${a.line}: balance after ${formatNaira(a.balanceAfter)} with ${a.direction} ${formatNaira(a.amount)} implies a negative balance before of ${formatNaira(balanceBefore)} (overdraft)`,
      });
      continue; // drop the alert; the rest of the input still processes
    }

    // exactOptionalPropertyTypes: optional fields must be assigned only when
    // present, never as explicit undefined.
    const normalised: NormalisedAlert = {
      id: "", // replaced below by the final a1..aN numbering
      line: a.line,
      direction: a.direction,
      amount: a.amount,
      balanceAfter: a.balanceAfter,
      balanceBefore,
      raw: a.raw,
    };
    if (a.ts !== undefined) normalised.ts = a.ts;
    if (a.day !== undefined) normalised.day = a.day;
    if (a.ref !== undefined) normalised.ref = a.ref;
    if (a.acct !== undefined) normalised.acct = a.acct;
    out.push(normalised);
  }

  // Ids are final only after invalid alerts are dropped, so a1..aN counts
  // surviving alerts in input order (plan section 3: "from input order").
  out.forEach((a, i) => {
    a.id = `a${i + 1}`;
  });

  return { alerts: out, problems };
}
