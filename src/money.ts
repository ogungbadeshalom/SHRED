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
 * Parse a naira amount string into kobo (bigint).
 * Accepts an optional currency prefix (NGN / N / ₦, case-insensitive),
 * thousands commas, and 0, 1 or 2 decimal places.
 *
 * The `line` argument (1-based) is attached to any thrown error so parse.ts
 * can point at the offending input line.
 */
export function parseKobo(input: string | number, line?: number): bigint {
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
      `exponent notation not allowed in amount "${s.trim()}"`,
      line,
    );
  }

  if (rest === "NaN" || rest === "nan") {
    throw new MoneyParseError("NAN", `amount is not a number ("${s.trim()}")`, line);
  }

  // Shape check: digits with optional thousands commas, optional fraction of
  // at most 2 digits. This single regex rejects stray characters, a trailing
  // dot, a leading dot, and 3+ decimals all at once.
  // Shape check, in two steps:
  // 1. Commas may only appear between digit runs (rejects "2,5.0", ",250", "250,").
  // 2. After stripping commas, the rest must be a digit run with an optional
  //    fraction of at most 2 digits — this rejects stray characters, a
  //    trailing dot, a leading dot, and 3+ decimals all at once.
  if (!/^[0-9]+(?:,[0-9]+)*(?:\.[0-9]{1,2})?$/.test(rest)) {
    const dot = rest.indexOf(".");
    if (dot !== -1 && /^[0-9]*\.[0-9]{3,}$/.test(rest)) {
      throw new MoneyParseError(
        "TOO_MANY_DECIMALS",
        `amount "${s.trim()}" has more than 2 decimal places`,
        line,
      );
    }
    throw new MoneyParseError(
      "STRAY_CHARS",
      `amount "${s.trim()}" contains characters other than digits, commas, or a decimal point`,
      line,
    );
  }

  const dotAt = rest.indexOf(".");
  const intPart = (dotAt === -1 ? rest : rest.slice(0, dotAt)).replace(/,/g, "");
  const fracPart = dotAt === -1 ? "" : rest.slice(dotAt + 1);
  // Pad the fraction to exactly 2 digits: ".5" means 50 kobo, not 5.
  const kobo = BigInt(intPart) * 100n + BigInt(fracPart.padEnd(2, "0"));

  if (negative) {
    throw new MoneyParseError("NEGATIVE", `negative amounts are not allowed ("${s.trim()}")`, line);
  }
  if (kobo > MAX_KOBO) {
    throw new MoneyParseError(
      "TOO_LARGE",
      `amount "${s.trim()}" exceeds the maximum of ${MAX_KOBO} kobo`,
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
