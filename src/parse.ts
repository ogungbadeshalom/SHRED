// parse.ts — plain-format text parser.
//
// parseText never throws on bad input (plan rule 5): every malformed line
// becomes a ParseProblem with a 1-based line number and reason, and good
// lines still parse. Input shape: one alert per line —
//   CR 25000.00 61240.50 [key=value ...]
// with optional ts/ref/acct/date tokens, blank lines and # comments ignored.

import { parseKobo, MoneyParseError, echoForMessage } from "./money.js";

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
 * Canonical form of an ISO-UTC timestamp: "YYYY-MM-DDTHH:MM:SS[.mmm]Z" —
 * offset collapsed to Z, fraction truncated to 3 digits (matching how
 * Date.parse reads it) and dropped when zero. Only call on strings that
 * already passed ISO_UTC_RE.
 */
function canonicalTs(ts: string): string {
  const z = ts.replace(/(?:\+00:00|-00:00)$/, "Z");
  const dot = z.indexOf(".");
  if (dot === -1) return z;
  const ms = (z.slice(dot + 1, -1) + "000").slice(0, 3);
  return ms === "000" ? z.slice(0, dot) + "Z" : z.slice(0, dot) + "." + ms + "Z";
}

/**
 * True when ts is a full ISO UTC timestamp for a real instant: the shape
 * must parse, and the parsed instant must round-trip back to the same
 * timestamp. Date.parse silently accepts impossible dates (2026-02-30
 * rolls to 2026-03-02, hour 24 rolls to the next day) and returns NaN
 * for month 13; the round-trip catches all three.
 */
function isValidTimestamp(ts: string): boolean {
  if (!ISO_UTC_RE.test(ts)) return false;
  const ms = Date.parse(ts);
  if (Number.isNaN(ms)) return false;
  return canonicalTs(ts) === new Date(ms).toISOString().replace(/\.000Z$/, "Z");
}

/**
 * True when the "MM-DD" tail of a validated day shape is a real calendar
 * day: month 1-12 and a day that exists in that month (31/30/29-leap/28).
 * A yearless "02-29" is accepted (real in leap years, and there is no year
 * to invalidate it); a dated "2025-02-29" is rejected because 2025 is not
 * a leap year. Issue #37 BUG 2.
 */
function isValidCalendarDay(date: string): boolean {
  const mm = Number.parseInt(date.slice(-5, -3), 10);
  const dd = Number.parseInt(date.slice(-2), 10);
  if (mm < 1 || mm > 12 || dd < 1) return false;
  const daysInMonth = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mm - 1] as number;
  // February: with a year present, allow day 29 only in leap years.
  if (mm === 2 && dd === 29 && DAY_FULL_RE.test(date)) {
    const yyyy = Number.parseInt(date.slice(0, 4), 10);
    const leap = (yyyy % 4 === 0 && yyyy % 100 !== 0) || yyyy % 400 === 0;
    return leap;
  }
  return dd <= daysInMonth;
}

/**
 * Split a line into whitespace-separated tokens, with double-quote support
 * (plan section 5.2 "quoted input"): a paired-quote region anywhere in the
 * line is one atomic value and its quotes are stripped, so ref="REF 123"
 * and "25,000.00" both survive tokenisation. A lone quote stays literal in
 * its token; the caller rejects any line that still carries one.
 */
function tokenize(line: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === '"') {
      const close = line.indexOf('"', i + 1);
      if (close !== -1) {
        cur += line.slice(i + 1, close);
        i = close + 1;
      } else {
        cur += ch; // unterminated: keep the quote so the line errors
        i++;
      }
      continue;
    }
    if (ch === " ") {
      if (cur !== "") tokens.push(cur);
      cur = "";
      i++;
      continue;
    }
    cur += ch;
    i++;
  }
  if (cur !== "") tokens.push(cur);
  return tokens;
}

/**
 * Parse plain-format alert text into alerts + per-line errors.
 * Never throws on any input; the only input-level failure (over the line
 * cap) is returned as an error, not raised.
 */
export function parseText(text: string): ParseResult {
  // Strip a UTF-8 BOM once, up front.
  const body = text.startsWith("﻿") ? text.slice(1) : text;
  const lines = body.split(/\r?\n/);
  // A trailing newline makes split produce one phantom empty final segment;
  // editors and wc -l don't count it, so neither do we (or the cap rejects
  // exactly MAX_LINES real lines).
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();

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

    const tokens = tokenize(line);
    // tokenize strips paired quotes and leaves lone ones literal, so any
    // surviving quote is unpaired — malformed quoting, a per-line error.
    if (tokens.some((tok) => tok.includes('"'))) {
      errors.push(problem("BAD_QUOTE", `unpaired double quote on this line`));
      continue;
    }
    // A currency-prefixed amount may be split by the space ("CR NGN 25,000.00
    // 61240.50" or "CR 25000.00 NGN 61,240.50"). Rejoin any "NGN"/"N"/"₦"
    // token with the token after it so parseKobo sees one string — before the
    // amount and before the balance alike. Scanned left to right; a currency
    // token followed by another currency token is left for the next step.
    for (let t = 0; t < tokens.length - 1; t++) {
      const cur = tokens[t] as string;
      if (["NGN", "N", "₦"].includes(cur.toUpperCase())) {
        const next = tokens[t + 1] as string;
        // Don't swallow a second prefix token ("N N 100.00" -> "N N100.00"
        // would hide the second one from this scan).
        if (!["NGN", "N", "₦"].includes(next.toUpperCase())) {
          tokens.splice(t, 2, `${cur} ${next}`);
        }
      }
    }
    const direction = (tokens[0] ?? "").toUpperCase();
    if (direction !== "CR" && direction !== "DR") {
      // User input is echoed bounded (issue #37): a 2MB token must never
      // make a 2MB message.
      errors.push(problem("BAD_DIRECTION", `expected CR or DR, got "${echoForMessage(tokens[0] ?? "")}"`));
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
        errors.push(problem("BAD_TOKEN", `expected key=value, got "${echoForMessage(tok)}"`));
        badField = true;
        continue;
      }
      const key = tok.slice(0, eq);
      const value = tok.slice(eq + 1);
      if (key !== "ts" && key !== "date" && key !== "ref" && key !== "acct") {
        // Unknown keys are tolerated (forward compatibility), but must still
        // carry a non-empty value.
        if (value === "") {
          // The key is user input too; bound its echo the same way (issue #37).
          errors.push(problem("EMPTY_VALUE", `key "${echoForMessage(key)}" has an empty value`));
          badField = true;
        }
        continue;
      }
      if (value === "") {
        errors.push(problem("EMPTY_VALUE", `key "${echoForMessage(key)}" has an empty value`));
        badField = true;
        continue;
      }
      if (fields[key] !== undefined) {
        errors.push(problem("DUPLICATE_KEY", `key "${echoForMessage(key)}" appears more than once`));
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
      amount = parseKobo(amountRaw, lineNumber); // amounts: zero rejected
    } catch (e) {
      if (e instanceof MoneyParseError) {
        errors.push(problem(e.code, e.message));
      } else {
        errors.push(problem("MONEY_ERROR", String(e)));
      }
      moneyBad = true;
    }
    try {
      balanceAfter = parseKobo(balanceRaw, lineNumber, { allowZero: true }); // 0.00 balance is valid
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
    if (ts !== undefined && !isValidTimestamp(ts)) {
      errors.push(problem("BAD_TS", `ts must be a full ISO UTC timestamp, got "${echoForMessage(ts)}"`));
      badField = true;
    }
    const date = fields.date;
    if (date !== undefined && !DAY_FULL_RE.test(date) && !DAY_SHORT_RE.test(date)) {
      errors.push(problem("BAD_DATE", `date must be YYYY-MM-DD or MM-DD, got "${echoForMessage(date)}"`));
      badField = true;
    } else if (date !== undefined && !isValidCalendarDay(date)) {
      // Shape is right; the day must still exist on a real calendar (issue
      // #37: ts= rejects 2026-02-30 via its round-trip, so date= must not
      // accept it either). Month/day live at the end in both forms; the
      // year (if any) is up front.
      errors.push(problem("BAD_DATE", `date must be YYYY-MM-DD or MM-DD, got "${echoForMessage(date)}"`));
      badField = true;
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
