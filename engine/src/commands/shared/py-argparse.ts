import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { pyRepr } from "../../core/entry.ts";
import { closestMatch } from "../../parity/difflib.ts";
import { pythonRegex } from "../../parity/regex.ts";

/** Python argparse `_negative_number_matcher` (`-\.?\d` matched at string start, Unicode `\d`). */
const NEG_NUM_RE = pythonRegex(String.raw`^-\.?\d`);
/** Python `str.strip()` whitespace characters accepted by `int()` (includes U+0085, excludes U+FEFF). */
const PY_TRIM_RE = pythonRegex(
  String.raw`^[\t\n\v\f\r \x85\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\v\f\r \x85\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$`,
  "g",
);
const PY_INT_BODY_RE = pythonRegex(String.raw`^([+-]?)(\p{Nd}(?:_?\p{Nd})*)\Z`);

// Zero code points for Unicode decimal digit blocks (\p{Nd}) used by Python int().
const DIGIT_ZERO = pythonRegex(String.raw`\p{Nd}`);
function normalizeDigits(body: string): string {
  let out = "";
  for (const ch of body) {
    if (ch === "_") continue;
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x30 && code <= 0x39) {
      out += ch;
      continue;
    }
    if (!DIGIT_ZERO.test(ch)) return "";
    // Every Unicode Nd block aligns its zero on a multiple of 10 except a few (search backward <= 9).
    let zero = code;
    while (zero > 0 && DIGIT_ZERO.test(String.fromCodePoint(zero - 1)) && code - zero < 9) {
      zero--;
    }
    out += String(code - zero);
  }
  return out;
}

export type PyIntResult =
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly overflow: boolean };

/** Parses base-10 text the way Python `int(value)` does, deferring past JS safe integer bounds. */
export function parsePyInt(value: string): PyIntResult {
  const trimmed = value.replace(PY_TRIM_RE, "");
  const match = PY_INT_BODY_RE.exec(trimmed);
  if (match === null) return { ok: false, overflow: false };
  const sign = match[1] ?? "";
  const digits = normalizeDigits(match[2] ?? "");
  if (digits === "") return { ok: false, overflow: false };
  const big = BigInt(sign + digits);
  if (big < BigInt(Number.MIN_SAFE_INTEGER) || big > BigInt(Number.MAX_SAFE_INTEGER)) {
    return { ok: false, overflow: true };
  }
  const num = Number(big);
  return { ok: true, value: num === 0 ? 0 : num };
}

/** True when Python argparse treats `token` as an option rather than a value (allows `-` and `-\.?\d`). */
export const isOptionToken = (token: string): boolean =>
  token.startsWith("-") && token !== "-" && !NEG_NUM_RE.test(token);

/** Parent parser error format used by `orch_cli.py` for unrecognized arguments and global `--harness`. */
export const parentUsageError = (problem: string): string =>
  `usage: orch.py [-h] <command> ...\norch.py: error: ${problem}\n`;

/** Exact or unique long-option prefix match, mirroring `_ArgumentParser._get_option_tuples`. */
export function resolvePrefix(
  name: string,
  candidates: Iterable<string>,
  suppressCheckoutAlias = false,
):
  | { readonly status: "exact" | "unique"; readonly flag: string }
  | { readonly status: "none" }
  | { readonly status: "ambiguous"; readonly matches: readonly string[] } {
  const all = [...candidates];
  if (all.includes(name)) return { status: "exact", flag: name };
  if (!name.startsWith("--") || name.length < 3) return { status: "none" };
  let matches = all.filter((flag) => flag.startsWith(name));
  if (suppressCheckoutAlias) {
    const filtered = matches.filter((flag) => flag !== "--repo-dir");
    if (filtered.length > 0) matches = filtered;
  }
  if (matches.length === 0) return { status: "none" };
  if (matches.length === 1 && matches[0] !== undefined)
    return { status: "unique", flag: matches[0] };
  return { status: "ambiguous", matches };
}

/** `orch_cli._unique_close_choice`: returns `undefined` if none or tied top two. */
export function uniqueCloseChoice(
  word: string,
  choices: readonly string[],
  cutoff = 0.6,
): { readonly defer: true } | { readonly defer: false; readonly value: string | undefined } {
  if (word.length >= 200 || choices.some((c) => c.length >= 200)) return { defer: true };
  return { defer: false, value: closestMatch(word, choices, cutoff, true) };
}

/** `get_close_matches(flag, visible, n=1, cutoff=0.8)` for `_flag_hints`. */
function closestFlag(
  flag: string,
  visible: readonly string[],
  cutoff = 0.8,
): { readonly defer: true } | { readonly defer: false; readonly value: string | undefined } {
  if (flag.length >= 200 || visible.some((c) => c.length >= 200)) return { defer: true };
  return { defer: false, value: closestMatch(flag, visible, cutoff) };
}

export const commandExample = (args: readonly string[]): string =>
  ["python3", "orch.py", ...args].map(shellQuote).join(" ");

/** Builds `orch_cli.py._flag_hints` lines for unknown `--` tokens, returning `undefined` if too long. */
export function buildFlagHints(
  command: string,
  visible: readonly string[],
  tokens: readonly string[],
): string | undefined {
  const hints: string[] = [];
  for (const token of tokens) {
    const cut = token.indexOf("=");
    const flag = cut < 0 ? token : token.slice(0, cut);
    if (!flag.startsWith("--") || flag === "--") continue;
    let hint: string;
    if (command === "select" && flag === "--tier") {
      hint = "use --complexity/--risk to specify the selection tier";
    } else {
      const close = closestFlag(flag, visible, 0.8);
      if (close.defer) return undefined;
      hint =
        close.value !== undefined
          ? `unknown flag ${pyRepr(flag)}; did you mean ${pyRepr(close.value)}?`
          : `see ${commandExample([command, "--help"])} for supported flags`;
    }
    if (!hints.includes(hint)) hints.push(hint);
  }
  return hints.map((hint) => `\n${hint}`).join("");
}

/** Rewrites the offending flag value to `replacement` for `corrected example:`. */
export function rewriteFlagValue(
  argv: readonly string[],
  start: number,
  rawValue: string,
  replacement: string,
  matchFlag: (name: string) => { isTarget: boolean; takesNoValue: boolean } | undefined,
): string[] | undefined {
  const out = [...argv];
  let at = start;
  while (at < out.length) {
    const token = out[at] ?? "";
    if (token === "--") break;
    const cut = token.indexOf("=");
    const name = cut < 0 ? token : token.slice(0, cut);
    const info = matchFlag(name);
    if (info === undefined) {
      at++;
      continue;
    }
    if (info.isTarget && (cut < 0 ? out[at + 1] : token.slice(cut + 1)) === rawValue) {
      if (cut >= 0) out[at] = `${name}=${replacement}`;
      else out[at + 1] = replacement;
      return out;
    }
    at += cut >= 0 || info.takesNoValue ? 1 : 2;
  }
  return undefined;
}
