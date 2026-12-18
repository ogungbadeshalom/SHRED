// money.ts — parse and format money as bigint kobo.
//
// Plan rule 2: money is bigint kobo, never floating point. Parsing rejects
// anything that would lose precision or smuggle in a float, and every
// rejection is a typed MoneyParseError so callers (parse.ts, the CLI) can
// report a reason and line number instead of catching blind Errors.

/** Max kobo the plan allows (10^15 naira = 1 quadrillion kobo). */
export const MAX_KOBO = 10n ** 15n;

/** Machine-readable reason codes so callers can branch without parsing text. */
export type MoneyErrorCode =
  | "EMPTY"
  | "NEGATIVE"
  | "ZERO"
  | "TOO_MANY_DECIMALS"
  | "NAN"
  | "EXP_NOTATION"
  | "TOO_LARGE"
  | "STRAY_CHARS";

export class MoneyParseError extends Error {
  readonly code: MoneyErrorCode;
  /** 1-based source line the caller was parsing; undefined for bare calls. */
  readonly line?: number;

  constructor(code: MoneyErrorCode, message: string, line?: number) {
    super(message);
    this.name = "MoneyParseError";
    this.code = code;
    if (line !== undefined) this.line = line;
  }
}

/**
 * Echo an offending value inside an error message, truncated to the first
 * MAX_ECHO characters with "…" when longer (plan rule 5: clear errors — a
 * 2,000,000-char token must never make a 2MB message; the CLI's report has
 * to survive spawnSync's 1MB maxBuffer and ordinary shell pipes).
 * Shared with parse.ts: its problem messages echo user tokens too, and every
 * echo of user input must use this one bounded policy (issue #37).
 */
const MAX_ECHO = 40;
export function echoForMessage(s: string): string {
  const t = s.trim();
  return t.length > MAX_ECHO ? `${t.slice(0, MAX_ECHO)}…` : t;
}

/** Context switches for parseKobo. */
export type ParseKoboOptions = {
  /**
   * Balances may legitimately be 0.00 (a drained account); amounts may not
   * (plan §3: amount is kobo > 0). parse.ts passes true for the balance
   * token and false (the default) for the amount token.
   */
  allowZero?: boolean;
};

/**
 * Parse a naira amount string into kobo (bigint).
 * Accepts an optional currency prefix (NGN / N / ₦, case-insensitive),
 * thousands commas, and 0, 1 or 2 decimal places.
 * Zero is rejected unless `options.allowZero` is set (balance context).
 *
 * The `line` argument (1-based) is attached to any thrown error so parse.ts
 * can point at the offending input line.
 */
export function parseKobo(
  input: string | number,
  line?: number,
  options?: ParseKoboOptions,
): bigint {
  // A JS number that round-trips to a clean string with ≤2 decimals is fine;
  // anything floaty (NaN, exponent forms) is rejected below via the string.
  const s =
    typeof input === "number" ? (Number.isFinite(input) ? String(input) : "NaN") : input;

  // Strip the currency prefix first: NGN, N, ₦ (case-insensitive), with or
  // without a space after it. The lookahead keeps "NaN" (which starts with N)
  // untouched so it reaches the NaN check below.
  let rest = s.trim();
  rest = rest.replace(/^(?:NGN|N|₦)(?=\s*[0-9])/i, "").trim();

  if (rest === "") throw new MoneyParseError("EMPTY", "empty amount", line);

  // Sign: only a bare minus is a negative; we never accept negatives.
  const negative = rest.startsWith("-");
  if (negative) rest = rest.slice(1);

  // Reject exponent notation explicitly, before any regex, so `1e5` gets a
  // precise reason instead of falling into STRAY_CHARS.
  if (/^[0-9.,]*[eE][0-9.,+-]*$/.test(rest)) {
    throw new MoneyParseError(
      "EXP_NOTATION",
      `exponent notation not allowed in amount "${echoForMessage(s)}"`,
      line,
    );
  }

  if (rest === "NaN" || rest === "nan") {
    throw new MoneyParseError("NAN", `amount is not a number ("${echoForMessage(s)}")`, line);
  }

  // Shape check, in two steps:
  // 1. Grouping: either a plain digit run (no commas), or comma groups of
  //    exactly 3 digits after a leading group of 1-3. Any comma forces full
  //    grouping, so "2,5.0", "12,34", "1,2,3" and mixed "1234,567" all fail.
  // 2. An optional fraction of at most 2 digits — this rejects stray
  //    characters, a trailing dot, a leading dot, and 3+ decimals all at once.
  if (!/^(?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)(?:\.[0-9]{1,2})?$/.test(rest)) {
    const dot = rest.indexOf(".");
    if (dot !== -1 && /^[0-9]*\.[0-9]{3,}$/.test(rest)) {
      throw new MoneyParseError(
        "TOO_MANY_DECIMALS",
        `amount "${echoForMessage(s)}" has more than 2 decimal places`,
        line,
      );
    }
    throw new MoneyParseError(
      "STRAY_CHARS",
      `amount "${echoForMessage(s)}" contains characters other than digits, commas, or a decimal point`,
      line,
    );
  }

  const dotAt = rest.indexOf(".");
  const intPart = (dotAt === -1 ? rest : rest.slice(0, dotAt)).replace(/,/g, "");
  const fracPart = dotAt === -1 ? "" : rest.slice(dotAt + 1);
  // Pad the fraction to exactly 2 digits: ".5" means 50 kobo, not 5.
  const kobo = BigInt(intPart) * 100n + BigInt(fracPart.padEnd(2, "0"));

  if (negative) {
    throw new MoneyParseError("NEGATIVE", `negative amounts are not allowed ("${echoForMessage(s)}")`, line);
  }
  // Plan §3: an amount is kobo > 0. Zero would be a zero-weight graph edge in
  // reconstruct.ts (undefined behaviour), so it is rejected here — unless the
  // caller is parsing a balance, which may legitimately be 0.00.
  if (kobo === 0n && options?.allowZero !== true) {
    throw new MoneyParseError("ZERO", `amount must be greater than zero ("${echoForMessage(s)}")`, line);
  }
  if (kobo > MAX_KOBO) {
    throw new MoneyParseError(
      "TOO_LARGE",
      `amount "${echoForMessage(s)}" exceeds the maximum of ${MAX_KOBO} kobo`,
      line,
    );
  }
  return kobo;
}

/**
 * Format kobo (bigint) as a naira string with thousands separators and
 * exactly 2 decimals, e.g. 6_124_050n -> "61,240.50".
 * Negative values are formatted with a leading minus sign.
 */
export function formatNaira(kobo: bigint): string {
  const negative = kobo < 0n;
  const abs = negative ? -kobo : kobo;
  const naira = abs / 100n;
  const cents = abs % 100n;

  // Insert thousands commas into the integer part.
  const digits = naira.toString();
  let grouped = "";
  for (let i = 0; i < digits.length; i++) {
    if (i > 0 && (digits.length - i) % 3 === 0) grouped += ",";
    grouped += digits[i];
  }
  if (grouped === "") grouped = "0";

  return `${negative ? "-" : ""}${grouped}.${cents.toString().padStart(2, "0")}`;
}
