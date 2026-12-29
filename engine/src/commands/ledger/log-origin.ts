import { isUtf8 } from "node:buffer";
import { isIPv6 } from "node:net";

import type { GitResult } from "../../core/entry.ts";
import { strip } from "../../core/yaml.ts";
import { printable, pythonOutputIsUtf8 } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { repoKey } from "../landing/identity.ts";
import { deferNow } from "../shared/result.ts";

type Env = Readonly<Record<string, string | undefined>>;

const WORKTREE = pythonRegex(String.raw`^t3-[a-f0-9]{6,}$|^wt(?:-|$)|-[a-f0-9]{8,}$`, "i");
const URL_SCHEME = pythonRegex(String.raw`^[A-Za-z][A-Za-z0-9+.-]*:`);
const URL_AUTHORITY = pythonRegex(String.raw`^//([^/?#]*)`);
const URL_SUFFIX = pythonRegex(String.raw`[?#].*$`);
const SCP_AUTHORITY = pythonRegex(String.raw`^[^/\\]+?:(?![/\\])`);
const BRACKETED_HOST = pythonRegex(String.raw`^\[([^\[\]]+)\](?::[^\[\]]*)?\Z`);
const IP_FUTURE = pythonRegex(String.raw`^v[0-9a-fA-F]+\..+\Z`);
const NON_ASCII = pythonRegex(String.raw`[^\x00-\x7f]`);
const URL_CONTROL = pythonRegex(String.raw`^[\x00-\x20]`);
const URL_DELIMITER = pythonRegex(String.raw`[/?#@:]`);
const PERCENT_BYTES = pythonRegex(String.raw`(?:%[0-9a-fA-F]{2})+`, "g");
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

function unquote(path: string): string {
  return path.replace(PERCENT_BYTES, (escapes) =>
    utf8.decode(Buffer.from(escapes.replaceAll("%", ""), "hex")),
  );
}

/** `urlsplit(raw).path` for ordinary authorities, or the path of an SCP-style remote. */
function remotePath(raw: string): string {
  if (!raw.includes("://")) return raw.replace(SCP_AUTHORITY, "");
  if (URL_CONTROL.test(raw)) deferNow("remote origin URL needs Python");
  const clean = raw.replaceAll("\t", "").replaceAll("\r", "").replaceAll("\n", "");
  const tail = clean.replace(URL_SCHEME, "");
  const authority = URL_AUTHORITY.exec(tail);
  const netloc = authority?.[1] ?? "";
  const normalized = netloc.replaceAll("@", "").replaceAll(":", "").normalize("NFKC");
  if (URL_DELIMITER.test(normalized)) return "";
  if (netloc.includes("[") !== netloc.includes("]")) return "";
  if (netloc.includes("[")) {
    const hostStart = netloc.lastIndexOf("@") + 1;
    const host = BRACKETED_HOST.exec(netloc.slice(hostStart))?.[1];
    if (host === undefined || netloc.indexOf("[") !== hostStart || netloc.indexOf("]") < hostStart)
      deferNow("Python's version decides a malformed bracketed remote host");
    if (!isIPv6(host) && !IP_FUTURE.test(host)) return "";
  }
  return tail.slice(authority?.[0].length ?? 0).replace(URL_SUFFIX, "");
}

export type LookupAlias = (name: string) => string | undefined;

export function derivedName(path: string, alias: LookupAlias, env: Env): string | undefined {
  const last = repoKey(path);
  const name = last.endsWith(".git") ? last.slice(0, -4) : last;
  const mapped = alias(name);
  if (mapped !== undefined) return printable(mapped, env);
  return name === "" || name === "unknown" || name.startsWith(".") || WORKTREE.test(name)
    ? undefined
    : printable(name, env);
}

export function remoteRepo(remote: GitResult, env: Env, alias: LookupAlias): string | undefined {
  if (remote.code !== 0) return undefined;
  if (NON_ASCII.test(remote.stdout) && !pythonOutputIsUtf8(env))
    deferNow("non-ASCII remote origin needs Python");
  if (remote.stdout.includes("\ufffd") && !isUtf8(remote.stdoutBytes))
    deferNow("invalid Git output needs Python");
  const path = remotePath(strip(remote.stdout));
  return derivedName(unquote(path), alias, env);
}
