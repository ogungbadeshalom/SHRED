// profile.ts — load and validate a JSON regex profile (plan section 4B).
//
// A profile is a JSON object describing how to parse bank-style text alerts
// with ONE regular expression using named groups:
//   direction  — the credit/debit word (mapped via directionWords)
//   amount     — the transaction amount (parsed by parseKobo)
//   balance    — the balance after the transaction (parsed by parseKobo)
//   day, month — optional; a date split across two groups. Which group the
//                profile names decides DD/MM vs MM/DD — no order is hardcoded.
//   ref, acct  — optional strings, copied through.
//
// loadProfile never throws (plan rule 5): every bad profile is a typed
// error the CLI can print without a stack trace, exiting 2.

export type Profile = {
  /** Human label, shown nowhere critical; for profile authors' comfort. */
  name?: string;
  /** The regex source. Compiled without g/y so .exec is stateless per line. */
  pattern: string;
  /** RegExp flags: i/m/s allowed, g/y stripped (statelessness), others rejected. */
  flags: string;
  /** Maps the captured direction word (lowercased) -> CR | DR. */
  directionWords: Record<string, "CR" | "DR">;
};

export type ProfileErrorCode =
  | "PROFILE_BAD_JSON"
  | "PROFILE_NOT_OBJECT"
  | "PROFILE_MISSING_PATTERN"
  | "PROFILE_BAD_PATTERN"
  | "PROFILE_MISSING_GROUP"
  | "PROFILE_BAD_DIRECTION_WORDS";

export type ProfileLoadError = {
  ok: false;
  code: ProfileErrorCode;
  message: string;
};

export type ProfileLoadResult = { ok: true; profile: Profile } | ProfileLoadError;

/** Required named groups; day/month/ref/acct are optional by contrast. */
const REQUIRED_GROUPS = ["direction", "amount", "balance"] as const;

/** Flags we strip silently vs reject. g/y would make .exec stateful per line. */
const STRIPPED_FLAGS = "gy";
const ALLOWED_FLAGS = "ims";

/**
 * Names of the named groups in a compiled regex. re.groups is undefined
 * until an exec succeeds (spec: it lives on the exec result), so scan the
 * pattern source instead: a "(?<name>" not preceded by "\\?(" or "(?<="
 * or "(?<!" is a capture-group name; character classes cannot contain a
 * bare "(" so no class-aware scan is needed beyond escape handling.
 */
function namedGroupsOf(re: RegExp): Set<string> {
  const names = new Set<string>();
  const src = re.source;
  let inClass = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === "\\") {
      i++;
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      continue;
    }
    if (ch === "(") {
      if (src[i + 1] === "?" && src[i + 2] === "<" && src[i + 3] !== "=" && src[i + 3] !== "!") {
        let j = i + 3;
        let name = "";
        while (j < src.length && src[j] !== ">") {
          name += src[j];
          j++;
        }
        names.add(name);
      }
    }
  }
  return names;
}

/**
 * Compile and validate a profile's regex: syntax must compile, flags must be
 * subset of allowed (after stripping g/y), and all required named groups must
 * exist in the pattern source.
 */
function compilePattern(
  pattern: string,
  flags: string,
): { ok: true; re: RegExp } | { ok: false; code: ProfileErrorCode; message: string } {
  let cleaned = "";
  for (const ch of flags) {
    if (STRIPPED_FLAGS.includes(ch)) continue;
    if (!ALLOWED_FLAGS.includes(ch)) {
      return {
        ok: false,
        code: "PROFILE_BAD_PATTERN",
        message: `profile flags "${flags}" contain unsupported flag "${ch}" (allowed: ${ALLOWED_FLAGS})`,
      };
    }
    if (!cleaned.includes(ch)) cleaned += ch;
  }

  let re: RegExp;
  try {
    re = new RegExp(pattern, cleaned);
  } catch (e) {
    return {
      ok: false,
      code: "PROFILE_BAD_PATTERN",
      message: `profile pattern does not compile: ${e instanceof Error ? e.message : String(e)}`,
    };
  }

  const groupNames = namedGroupsOf(re);
  const missing = REQUIRED_GROUPS.filter((g) => !groupNames.has(g));
  if (missing.length > 0) {
    return {
      ok: false,
      code: "PROFILE_MISSING_GROUP",
      message: `profile pattern is missing required named group(s): ${missing.join(", ")}`,
    };
  }
  return { ok: true, re };
}

/** Validate directionWords: every value must normalise to CR or DR. */
function parseDirectionWords(
  raw: unknown,
): { ok: true; words: Record<string, "CR" | "DR"> } | { ok: false; message: string } {
  if (raw === undefined) {
    return { ok: true, words: { credit: "CR", debit: "DR" } };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, message: "directionWords must be an object mapping words to CR or DR" };
  }
  const words: Record<string, "CR" | "DR"> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const dir = typeof value === "string" ? value.toUpperCase() : "";
    if (dir !== "CR" && dir !== "DR") {
      return {
        ok: false,
        message: `directionWords.${key} must map to "CR" or "DR", got ${JSON.stringify(value)}`,
      };
    }
    words[key.toLowerCase()] = dir;
  }
  return { ok: true, words };
}

/**
 * Parse profile JSON text into a validated Profile. Never throws.
 * All failures are typed errors with a machine-readable code.
 */
export function loadProfile(text: string): ProfileLoadResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return {
      ok: false,
      code: "PROFILE_BAD_JSON",
      message: `profile is not valid JSON: ${e instanceof Error ? e.message : String(e)}`,
    };
  }

  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return {
      ok: false,
      code: "PROFILE_NOT_OBJECT",
      message: "profile must be a JSON object",
    };
  }

  const obj = raw as Record<string, unknown>;

  if (typeof obj.pattern !== "string") {
    return {
      ok: false,
      code: "PROFILE_MISSING_PATTERN",
      message: 'profile must have a string "pattern" with named groups direction, amount, balance',
    };
  }

  if (obj.flags !== undefined && typeof obj.flags !== "string") {
    return {
      ok: false,
      code: "PROFILE_BAD_PATTERN",
      message: "profile flags must be a string",
    };
  }

  const compiled = compilePattern(obj.pattern, obj.flags ?? "");
  if (!compiled.ok) return compiled;

  const words = parseDirectionWords(obj.directionWords);
  if (!words.ok) {
    return { ok: false, code: "PROFILE_BAD_DIRECTION_WORDS", message: words.message };
  }

  const profile: Profile = {
    pattern: obj.pattern,
    flags: (obj.flags ?? "").replace(new RegExp(`[${STRIPPED_FLAGS}]`, "g"), ""),
    directionWords: words.words,
  };
  if (typeof obj.name === "string") profile.name = obj.name;
  return { ok: true, profile };
}
