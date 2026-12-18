// parse.ts — plain-format text parser.
//
// parseText never throws on bad input (plan rule 5): every malformed line
// becomes a ParseProblem with a 1-based line number and reason, and good
// lines still parse. Input shape: one alert per line —
//   CR 25000.00 61240.50 [key=value ...]
// with optional ts/ref/acct/date tokens, blank lines and # comments ignored.

import { parseKobo, MoneyParseError, echoForMessage } from "./money.js";
import type { Profile } from "./profile.js";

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
 *
 * The composed "MM-DD" string must be well-formed for the tail slices to be
 * read as month/day; callers either pass a shape-validated day (plain
 * format) or a padded 2-digit composition (profile format). NaN inputs
 * (non-numeric captures) are rejected by the range checks.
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
export function parseText(text: string, profile?: Profile): ParseResult {
  return profile === undefined ? parsePlain(text) : parseTextWithProfile(text, profile);
}

/** Parse plain-format alert text (format A). See parseText for the contract. */
function parsePlain(text: string): ParseResult {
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

// ─── Profile format (plan section 4B) ────────────────────────────────────────
// The same input contract as the plain format (BOM/CRLF/comments/cap, never
// throw, per-line problems with line numbers, good lines still parse), but
// each line is matched by ONE user-supplied regex with named groups instead
// of tokenised. Amount/balance captures go straight to parseKobo so every
// money rule (commas, NGN/N/₦ prefixes, typed rejections) carries over.

/** Parse one profile-matched line's money capture; a rejection is a problem. */
function profileMoney(
  value: string | undefined,
  what: string,
  profileName: string,
  line: number,
  errors: ParseProblem[],
  allowZero: boolean,
): bigint | undefined {
  if (value === undefined) return undefined; // group absent this line
  try {
    return parseKobo(value, line, { allowZero });
  } catch (e) {
    if (e instanceof MoneyParseError) {
      errors.push({
        line,
        code: e.code,
        // User input is echoed bounded (issue #37): e.message already holds
        // the bounded echo from parseKobo; the raw capture must not double
        // the size of the message.
        message: `${what} "${echoForMessage(value)}" from profile ${profileName}: ${e.message}`,
      });
    } else {
      errors.push({ line, code: "MONEY_ERROR", message: String(e) });
    }
    return undefined;
  }
}

/**
 * Parse profile-format text: each line is matched against the profile's
 * regex; named groups fill the alert. Never throws on any input. Required
 * groups are direction/amount/balance; day+month are optional (both must be
 * present for a date; the profile decides DD/MM vs MM/DD by which group it
 * names), ref and acct are optional.
 */
export function parseTextWithProfile(text: string, profile: Profile): ParseResult {
  const body = text.startsWith("﻿") ? text.slice(1) : text;
  const lines = body.split(/\r?\n/);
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

  const re = new RegExp(profile.pattern, profile.flags);
  const words = new Map<string, "CR" | "DR">();
  for (const [k, v] of Object.entries(profile.directionWords)) words.set(k.toLowerCase(), v);

  const alerts: ParsedAlert[] = [];
  const errors: ParseProblem[] = [];

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i] as string;
    const line = rawLine.replace(/\t/g, " ").trim();
    if (line === "" || line.startsWith("#")) continue;

    const lineNumber = i + 1;
    const match = re.exec(line);
    if (match === null) {
      errors.push({
        line: lineNumber,
        code: "PROFILE_NO_MATCH",
        message: `line does not match profile ${profile.name ? `"${profile.name}"` : "pattern"}`,
      });
      continue;
    }
    const g = match.groups ?? {};

    // Direction word: case-insensitive lookup in the profile's word map.
    const directionWord = (g.direction ?? "").toLowerCase();
    const direction = words.get(directionWord);
    if (direction === undefined) {
      errors.push({
        line: lineNumber,
        code: "PROFILE_BAD_DIRECTION",
        message: `direction word "${echoForMessage(g.direction ?? "")}" is not mapped in the profile's directionWords`,
      });
      continue;
    }

    // Money: parseKobo does all the rules; rejections keep their typed codes.
    let moneyBad = false;
    const amount = profileMoney(
      g.amount,
      "amount",
      profile.name ?? "pattern",
      lineNumber,
      errors,
      false, // amounts: zero rejected (plan §3, matching the plain format)
    );
    if (amount === undefined) moneyBad = true;
    const balanceAfter = profileMoney(
      g.balance,
      "balance",
      profile.name ?? "pattern",
      lineNumber,
      errors,
      true, // a 0.00 balance is legitimate (drained account), as in plain
    );
    if (balanceAfter === undefined) moneyBad = true;

    // Date: day+month must both be captured (a half date is ambiguous, never
    // guessed) and must be in calendar range. Stored as a coarse MM-DD key.
    let day: string | undefined;
    const dayStr = g.day;
    const monthStr = g.month;
    if (dayStr !== undefined || monthStr !== undefined) {
      if (dayStr === undefined || monthStr === undefined) {
        errors.push({
          line: lineNumber,
          code: "PROFILE_BAD_DATE",
          // Captures are user input; bound their echoes (issue #37).
          message: `profile captures only ${dayStr !== undefined ? "day" : "month"} (${echoForMessage(dayStr ?? monthStr ?? "")}); both day and month are needed`,
        });
      } else {
        const dayNum = Number.parseInt(dayStr, 10);
        const monthNum = Number.parseInt(monthStr, 10);
        // Real calendar day (issue #37 BUG 2, profile form): the composed
        // MM-DD key must exist on a calendar, not just pass 1-31 ranges.
        // Out-of-range month/day fail the same check (mm 1-12, dd >= 1).
        const composed = `${String(monthNum).padStart(2, "0")}-${String(dayNum).padStart(2, "0")}`;
        if (!isValidCalendarDay(composed)) {
          errors.push({
            line: lineNumber,
            code: "PROFILE_BAD_DATE",
            message: `date ${echoForMessage(dayStr)}/${echoForMessage(monthStr)} is out of calendar range`,
          });
        } else {
          day = composed;
        }
      }
    }

    if (moneyBad || amount === undefined || balanceAfter === undefined) {
      continue;
    }
    if (day === undefined && (dayStr !== undefined || monthStr !== undefined)) {
      continue;
    }

    const alert: ParsedAlert = {
      id: `a${alerts.length + 1}`,
      line: lineNumber,
      direction,
      amount,
      balanceAfter,
      raw: rawLine,
    };
    if (day !== undefined) alert.day = day;
    if (g.ref !== undefined) alert.ref = g.ref;
    if (g.acct !== undefined) alert.acct = g.acct;
    alerts.push(alert);
  }

  return { alerts, errors };
}

/**
 * Resolve coarse "MM-DD" day keys to "YYYY-MM-DD" with the --year value
 * (plan 4B: a date without a year is never guessed — the user names one).
 * Full "YYYY-MM-DD" keys are already resolved and left untouched. Pure:
 * returns new alert objects, the input is never mutated.
 */
export function resolveDayYears<T extends { day?: string }>(
  alerts: readonly T[],
  year: number,
): T[] {
  return alerts.map((a) => {
    if (a.day === undefined || !/^\d{2}-\d{2}$/.test(a.day)) return a;
    return { ...a, day: `${year}-${a.day}` };
  });
}
