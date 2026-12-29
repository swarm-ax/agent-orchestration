// `_check_policy_links`: the links of a policy's free-text fields.
import { lstatSync, readlinkSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";

import { pyRepr } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "./types.ts";

const link = pythonRegex(String.raw`!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)`, "g");
const codeSpan = pythonRegex("`[^`\n]*`", "g");
const elsewhere = pythonRegex(String.raw`^(?:[A-Za-z][A-Za-z0-9+.-]*:|//)`);

const escapes = pythonRegex("(?:%[0-9A-Fa-f]{2})+", "g");
const replacing = new TextDecoder("utf-8", { ignoreBOM: true });

/** The link's file part as `urllib.parse.unquote` decodes it: a bad byte becomes U+FFFD. */
function linkedPath(target: string): string {
  const path = target
    .split("#", 1)
    .join("")
    .replaceAll(escapes, (run) =>
      replacing.decode(
        Uint8Array.from(run.slice(1).split("%"), (byte) => Number.parseInt(byte, 16)),
      ),
    );
  // Python stops at a NUL in a path.
  return path.includes("\0") ? deferNow("link target needs Python") : path;
}

/**
 * `os.path.realpath`, which reads links but never stats their target: a part that cannot be read
 * stays as written, and so does a link that leads back to itself.
 */
export function realPath(path: string): string {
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

/** `os.path.isfile`, `isdir` and `exists`: any error (mode, loop, length) is a no. */
export function kindOf(path: string): "file" | "directory" | "other" | undefined {
  try {
    const info = statSync(path);
    return info.isFile() ? "file" : info.isDirectory() ? "directory" : "other";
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
