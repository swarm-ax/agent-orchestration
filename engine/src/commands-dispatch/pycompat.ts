export { pyRepr } from "../core/policy-text.ts";

// Python text rules the commands depend on. Non-ASCII text defers, so the Unicode tables of the
// running Node never decide what Python's `str` methods would.
const pySpace = " \t\n\v\f\r\x1c\x1d\x1e\x1f";
const shellSafe = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_@%+=:,./-";
const efforts = ["none", "low", "medium", "high", "xhigh", "max", "ultra"];

export const serviceTiers: readonly string[] = ["default", "fast", "ultrafast"];

export function isAscii(text: string): boolean {
  for (let at = 0; at < text.length; at++) if (text.charCodeAt(at) > 0x7f) return false;
  return true;
}

/** `str.isprintable()` for ASCII text. */
export function isPrintable(text: string): boolean {
  for (let at = 0; at < text.length; at++) {
    const code = text.charCodeAt(at);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

/** `str.strip()` for ASCII text. */
export function pyStrip(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && pySpace.includes(text[start] ?? "")) start++;
  while (end > start && pySpace.includes(text[end - 1] ?? "")) end--;
  return text.slice(start, end);
}

/** `core._parse_pme(value, allow_slash=True)` for ASCII text: is it `provider:model@effort`? */
export function isProviderModelEffort(value: string): boolean {
  if (pyStrip(value) === "" || !isPrintable(value) || value.includes(";")) return false;
  const text = pyStrip(value);
  const at = text.lastIndexOf("@");
  if (at < 0) return false;
  const pair = pyStrip(text.slice(0, at));
  const effort = pyStrip(text.slice(at + 1)).toLowerCase();
  const colon = pair.indexOf(":");
  const slash = pair.indexOf("/");
  const cut = colon >= 0 ? colon : slash;
  if (cut < 0) return false;
  const provider = pyStrip(pair.slice(0, cut));
  const model = pyStrip(pair.slice(cut + 1));
  return provider !== "" && model !== "" && !provider.includes(" ") && efforts.includes(effort);
}

/** `shlex.quote`. */
export function shellQuote(text: string): string {
  if (text === "") return "''";
  const safe = text.split("").every((char) => shellSafe.includes(char));
  return safe ? text : "'" + text.replaceAll("'", `'"'"'`) + "'";
}

/** `str(Path(text))` when it equals `text`; otherwise `undefined` (the caller defers). */
export function plainPath(text: string): string | undefined {
  const parts = text.split("/").filter((part) => part !== "" && part !== ".");
  const rebuilt = (text.startsWith("/") ? "/" : "") + parts.join("/");
  return (rebuilt === "" ? "." : rebuilt) === text ? text : undefined;
}
