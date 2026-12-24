import { pythonRegex } from "../../parity/regex.ts";

// `_runs`: opaque turn identities. A leaf module, so the ledger writer can use it natively.

const PLAIN = pythonRegex(String.raw`^[A-Za-z0-9._:/-]+\Z`);
const HEX = pythonRegex(String.raw`^[0-9a-fA-F]{2}\Z`);

/** One `re.sub(r"%([0-9a-fA-F]{2})", chr(int(XX, 16)))` pass, left to right without overlaps. */
function unescaped(text: string): string {
  let out = "";
  for (let at = 0; at < text.length; at++) {
    const hex = text.slice(at + 1, at + 3);
    const escape = text[at] === "%" && HEX.test(hex);
    out += escape ? String.fromCharCode(Number.parseInt(hex, 16)) : (text[at] ?? "");
    if (escape) at += 2;
  }
  return out;
}

/**
 * `_runs.key`: the raw spelling when it holds 1-200 characters that match the plain alphabet after up
 * to four percent decodes. A string over 200 UTF-16 units but not over 200 code points holds an astral
 * character, which the alphabet rejects too.
 */
export function runKey(value: unknown): string | undefined {
  if (typeof value !== "string" || value === "" || value.length > 200) return undefined;
  return PLAIN.test(decodedRun(value)) ? value : undefined;
}

/** `_runs._decoded`: up to four percent-decoding passes, stopping once no `%` is left. */
export function decodedRun(value: string): string {
  let text = value;
  for (let round = 0; round < 4 && text.includes("%"); round++) text = unescaped(text);
  return text;
}
