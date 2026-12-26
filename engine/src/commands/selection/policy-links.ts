// `_check_policy_links`: the links of a policy's free-text fields, and which diagnostics that quote
// policy text read the same under every supported Python.
import { lstatSync, readlinkSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";

import { pyRepr } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { isUnstablePoint, printableAnswer } from "../landing/forge/forge-text.ts";
import { deferNow } from "./types.ts";

const re = (source: string, flags = "") => pythonRegex(source, flags);
const link = re(String.raw`!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)`, "g");
const codeSpan = re("`[^`\n]*`", "g");
const elsewhere = re(String.raw`^(?:[A-Za-z][A-Za-z0-9+.-]*:|//)`);

/** The link's file part, percent-decoded as `urllib.parse.unquote` does. */
function linkedPath(target: string): string {
  const path = target.split("#", 1).join("");
  try {
    const decoded = path.includes("%") ? decodeURIComponent(path) : path;
    if (!decoded.includes("\0")) return decoded;
  } catch {
    // Python keeps or replaces what is not a valid UTF-8 escape.
  }
  return deferNow("link target needs Python");
}

/**
 * `os.path.realpath`, which reads links but never stats their target: a part that cannot be read
 * stays as written, and so does a link that leads back to itself.
 */
function realPath(path: string): string {
  const rest = path.split("/").toReversed();
  const seen = new Map<string, string | undefined>();
  const open: { link: string; depth: number }[] = [];
  let at = "/";
  while (rest.length > 0 || open.length > 0) {
    // A link is resolved once every part of its target has been read.
    const last = open.at(-1);
    if (last !== undefined && rest.length === last.depth) {
      seen.set(last.link, at);
      open.pop();
      continue;
    }
    const name = rest.pop() ?? "";
    if (name === "" || name === ".") continue;
    if (name === "..") {
      at = resolve(at, "..");
      continue;
    }
    const next = at === "/" ? `/${name}` : `${at}/${name}`;
    if (seen.has(next)) {
      at = seen.get(next) ?? next;
      continue;
    }
    const target = linkTarget(next);
    if (target === undefined) {
      at = next;
      continue;
    }
    // Node decodes a name that is not UTF-8 into another one.
    if (target.includes("\ufffd")) deferNow("link target needs Python");
    if (target.startsWith("/")) at = "/";
    seen.set(next, undefined);
    open.push({ link: next, depth: rest.length });
    rest.push(...target.split("/").toReversed());
  }
  return at;
}

function linkTarget(path: string): string | undefined {
  try {
    return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : undefined;
  } catch {
    return undefined;
  }
}

/** `os.path.exists` and `os.path.isfile`: any error is a no. */
function kindOf(path: string): "file" | "other" | undefined {
  try {
    return statSync(path).isFile() ? "file" : "other";
  } catch {
    return undefined;
  }
}

/** The broken links of one free-text field of the policy file `source` of `dir`. */
export function linkErrors(key: string, text: string, dir: string, source: string): string[] {
  const root = realPath(dir);
  const base = resolve(dir, source, "..");
  const errors: string[] = [];
  for (const match of text.replaceAll(codeSpan, "").matchAll(link)) {
    const target = match[1] ?? "";
    if (elsewhere.test(target)) continue;
    const path = linkedPath(target);
    // `resolve` drops a trailing slash, as Python's `normpath` does.
    const places = path.startsWith("/")
      ? [resolve(root, "." + path)]
      : [resolve(base, path), resolve(root, path)];
    // A place that leaves the checkout is dropped before anything stats it.
    const inside = places.filter((place) => !relative(root, realPath(place)).startsWith(".."));
    if (!inside.some((place) => kindOf(place) !== undefined))
      errors.push(`${key}: broken link ${pyRepr(target)} (not found in repo)`);
    else if (
      path.split("/").at(-1) === "SKILL.md" &&
      !inside.some((place) => kindOf(place) === "file")
    )
      errors.push(`${key}: linked SKILL.md does not exist: ${pyRepr(target)}`);
  }
  return errors;
}

const escapes = re(String.raw`\\[uU]([0-9a-f]{4,8})`, "g");
/**
 * Defers a diagnostic that quotes a character Python escapes or not by its Unicode version, whether
 * the engine printed the character or its escape.
 */
export function stableText(messages: readonly string[]): void {
  for (const message of messages) {
    const hidden = [...message.matchAll(escapes)].map((match) =>
      Number.parseInt(match[1] ?? "", 16),
    );
    const known = (char: string) => printableAnswer(char, true) !== undefined;
    if (!Array.from(message).every(known) || hidden.some(isUnstablePoint))
      deferNow("non-ASCII diagnostic");
  }
}
