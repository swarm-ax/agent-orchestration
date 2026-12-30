import { isIPv6 } from "node:net";

import { pyNormpath } from "../commands/shared/paths.ts";
import { strip } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";

const SCP_PREFIX = pythonRegex(String.raw`^[^/\\]+?:(?![/\\])`);
const SEPARATORS = pythonRegex(String.raw`[\\/]`);
const URL_DELIMITERS = pythonRegex("[/?#@:]");
const AUTHORITY_DELIMITERS = pythonRegex("[@:#?]", "g");
const BRACKETED_HOST = pythonRegex(String.raw`^\[([^\]]+)\](?::.*)?\Z`, "s");
const IPV_FUTURE = pythonRegex(String.raw`^v[0-9a-fA-F]+\..+\Z`);
const URL_WHITESPACE = pythonRegex(String.raw`[\t\r\n]`, "g");
const URL_SCHEME = pythonRegex("^[A-Za-z][A-Za-z0-9+.-]*:");
const URL_PATH_START = pythonRegex("[/?#]");
const URL_PATH_END = pythonRegex("[?#]");
const URL_ESCAPES = pythonRegex("(?:%[0-9a-fA-F]{2})+", "g");

/** Python `_repo_key` on POSIX paths: normpath, last path segment, default "unknown". */
export function reportRepoKey(raw: string): string {
  const s = strip(raw);
  let end = s.length;
  while (end > 0 && (s[end - 1] === "/" || s[end - 1] === "\\")) end -= 1;
  const trimmed = s.slice(0, end);
  const normalized = pyNormpath(trimmed);
  const last = normalized.split(SEPARATORS).at(-1) ?? "";
  return last === "" ? "unknown" : last;
}

function validAuthority(authority: string): boolean {
  if (URL_DELIMITERS.test(authority.replaceAll(AUTHORITY_DELIMITERS, "").normalize("NFKC")))
    return false;
  if (!authority.includes("[") && !authority.includes("]")) return true;
  if (!authority.includes("[") || !authority.includes("]")) return false;
  const host = authority.slice(authority.lastIndexOf("@") + 1);
  const bracketed = BRACKETED_HOST.exec(host)?.[1];
  if (bracketed === undefined) return false;
  return isIPv6(bracketed) || IPV_FUTURE.test(bracketed);
}

/** Git's origin is inspected for a path, without URL normalization or a network request. */
function urlOriginPath(raw: string): string {
  let start = 0;
  while (raw.charCodeAt(start) <= 0x20) start++;
  const url = raw.slice(start).replaceAll(URL_WHITESPACE, "").replace(URL_SCHEME, "");
  let path = url;
  if (url.startsWith("//")) {
    const rest = url.slice(2);
    const end = rest.search(URL_PATH_START);
    const authority = end === -1 ? rest : rest.slice(0, end);
    if (!validAuthority(authority)) return "";
    path = end === -1 ? "" : rest.slice(end);
  }
  return path.split(URL_PATH_END, 1)[0] ?? "";
}

/** URL paths use percent escapes; malformed escapes are kept and invalid UTF-8 is replaced. */
export function reportOriginPath(raw: string): string {
  const path = raw.includes("://") ? urlOriginPath(raw) : raw.replace(SCP_PREFIX, "");
  return path.replaceAll(URL_ESCAPES, (escapes) =>
    Buffer.from(escapes.replaceAll("%", ""), "hex").toString("utf8"),
  );
}
