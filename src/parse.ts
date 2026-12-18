// parse.ts — plain-format text parser.
//
// parseText never throws on bad input (plan rule 5): every malformed line
// becomes a ParseProblem with a 1-based line number and reason, and good
// lines still parse. Input shape: one alert per line —
//   CR 25000.00 61240.50 [key=value ...]
// with optional ts/ref/acct/date tokens, blank lines and # comments ignored.

import { parseKobo, MoneyParseError } from "./money.js";

/** A parsed alert before normalisation (ids/ids/balanceBefore come later). */
export type ParsedAlert = {
  id: string;
  line: number;
  direction: "CR" | "DR";
  amount: bigint; // kobo, > 0
  balanceAfter: bigint; // kobo
  ts?: number; // ms epoch, only when a full ISO timestamp was given
  day?: string; // "MM-DD" or "YYYY-MM-DD" when only a date was given
  ref?: string;
  acct?: string;
  raw: string;
};

/** One malformed line (or input-level problem), with its reason. */
export type ParseProblem = {
  line: number; // 0 means the whole input, not one line
  code: string;
  message: string;
};

export type ParseResult = {
  alerts: ParsedAlert[];
  errors: ParseProblem[];
};

/** Hard cap on input lines (plan section 4). */
export const MAX_LINES = 200_000;

const ISO_UTC_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|\+00:00|-00:00)$/;
const DAY_FULL_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_SHORT_RE = /^\d{2}-\d{2}$/;

/**
 * Parse plain-format alert text into alerts + per-line errors.
 * Never throws on any input; the only input-level failure (over the line
 * cap) is returned as an error, not raised.
 */
export function parseText(text: string): ParseResult {
  // Strip a UTF-8 BOM once, up front.
  const body = text.startsWith("﻿") ? text.slice(1) : text;
  const lines = body.split(/\r?\n/);

  if (lines.length > MAX_LINES) {
    return {
      alerts: [],
      errors: [
        {
          line: 0,
          code: "TOO_MANY_LINES",
          message: `input has ${lines.length.toLocaleString("en-US")} lines; the cap is ${MAX_LINES.toLocaleString("en-US")} lines`,
        },
      ],
    };
  }

  const alerts: ParsedAlert[] = [];
  const errors: ParseProblem[] = [];

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i] as string;
    // Tabs are whitespace separators; normalise them to spaces.
    const line = rawLine.replace(/\t/g, " ").trim();
    if (line === "" || line.startsWith("#")) continue;

    const lineNumber = i + 1;
    const problem = (code: string, message: string): ParseProblem => ({
      line: lineNumber,
      code,
      message,
    });

    const tokens = line.split(/\s+/);
    // A currency-prefixed amount may be split by the space ("CR NGN 25,000.00 …").
    // Rejoin "NGN"/"N"/"₦" tokens with the next token so parseKobo sees one string.
    if (
      tokens.length >= 3 &&
      ["NGN", "N", "₦"].includes(tokens[1]!.toUpperCase())
    ) {
      tokens.splice(1, 2, `${tokens[1]} ${tokens[2]}`);
    }
    const direction = (tokens[0] ?? "").toUpperCase();
    if (direction !== "CR" && direction !== "DR") {
      errors.push(problem("BAD_DIRECTION", `expected CR or DR, got "${tokens[0] ?? ""}"`));
      continue;
    }
    const amountRaw = tokens[1];
    if (amountRaw === undefined) {
      errors.push(problem("MISSING_AMOUNT", "missing amount after direction"));
      continue;
    }
    const balanceRaw = tokens[2];
    if (balanceRaw === undefined) {
      errors.push(problem("MISSING_BALANCE", "missing balance-after after amount"));
      continue;
    }

    // Optional key=value tokens start at token 4.
    const fields: Partial<Record<"ts" | "day" | "ref" | "acct" | "date", string>> = {};
    let badField = false;
    for (let t = 3; t < tokens.length; t++) {
      const tok = tokens[t] as string;
      const eq = tok.indexOf("=");
      if (eq === -1) {
        errors.push(problem("BAD_TOKEN", `expected key=value, got "${tok}"`));
        badField = true;
        continue;
      }
      const key = tok.slice(0, eq);
      const value = tok.slice(eq + 1);
      if (key !== "ts" && key !== "date" && key !== "ref" && key !== "acct") {
        // Unknown keys are tolerated (forward compatibility), but must still
        // carry a non-empty value.
        if (value === "") {
          errors.push(problem("EMPTY_VALUE", `key "${key}" has an empty value`));
          badField = true;
        }
        continue;
      }
      if (value === "") {
        errors.push(problem("EMPTY_VALUE", `key "${key}" has an empty value`));
        badField = true;
        continue;
      }
      if (fields[key] !== undefined) {
        errors.push(problem("DUPLICATE_KEY", `key "${key}" appears more than once`));
        badField = true;
        continue;
      }
      fields[key] = value;
    }

    // Amount + balance; collect money errors as line problems.
    let amount = 0n;
    let balanceAfter = 0n;
    let moneyBad = false;
    try {
      amount = parseKobo(amountRaw, lineNumber);
    } catch (e) {
      if (e instanceof MoneyParseError) {
        errors.push(problem(e.code, e.message));
      } else {
        errors.push(problem("MONEY_ERROR", String(e)));
      }
      moneyBad = true;
    }
    try {
      balanceAfter = parseKobo(balanceRaw, lineNumber);
    } catch (e) {
      if (e instanceof MoneyParseError) {
        errors.push(problem(e.code, e.message));
      } else {
        errors.push(problem("MONEY_ERROR", String(e)));
      }
      moneyBad = true;
    }

    // Validate field values even when the line is already bad, so one line
    // can report all of its problems at once.
    const ts = fields.ts;
    if (ts !== undefined && !ISO_UTC_RE.test(ts)) {
      errors.push(problem("BAD_TS", `ts must be a full ISO UTC timestamp, got "${ts}"`));
      badField = true;
    }
    const date = fields.date;
    if (date !== undefined && !DAY_FULL_RE.test(date) && !DAY_SHORT_RE.test(date)) {
      errors.push(problem("BAD_DATE", `date must be YYYY-MM-DD or MM-DD, got "${date}"`));
      badField = true;
    } else if (date !== undefined) {
      // Shape is right; check the calendar ranges (month 1-12, day 1-31).
      // Month/day live at the end in both forms; the year (if any) is up front.
      const mm = Number.parseInt(date.slice(-5, -3), 10);
      const dd = Number.parseInt(date.slice(-2), 10);
      if (mm < 1 || mm > 12 || dd < 1 || dd > 31) {
        errors.push(problem("BAD_DATE", `date must be YYYY-MM-DD or MM-DD, got "${date}"`));
        badField = true;
      }
    }

    // Any problem on the line: skip the alert, keep parsing the rest.
    if (badField || moneyBad) continue;

    const alert: ParsedAlert = {
      id: `a${alerts.length + 1}`,
      line: lineNumber,
      direction,
      amount,
      balanceAfter,
      raw: rawLine,
    };
    if (fields.ts !== undefined) alert.ts = Date.parse(fields.ts as string);
    if (fields.date !== undefined) alert.day = fields.date;
    if (fields.ref !== undefined) alert.ref = fields.ref;
    if (fields.acct !== undefined) alert.acct = fields.acct;
    alerts.push(alert);
  }

  return { alerts, errors };
}
