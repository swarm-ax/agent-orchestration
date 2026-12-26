// #617 twin replay: the ids a call finds keep their value when compared, so finding more only makes
// calls differ. A UUID is matched with no boundary, as it may sit next to `_`, a letter or a hex
// digit in a name, a link's target or a binary file. A link in a copy is read, never followed.
import { readlinkSync } from "node:fs";
import { dirname, join } from "node:path";

import type { Side } from "./compare.ts";
import { capped, snapshot, touched, UNREAD, type Tree } from "./tree.ts";

const FOUND = /[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}/giu;

/** The UUIDs in `text`, in lower case. */
export const found = (text: string): string[] =>
  [...text.matchAll(FOUND)].map(([id]) => id.toLowerCase());

/** Each link's target along `path`, a dangling one too, and where the walk ends, as Python's
 *  `realpath` walks it, which follows every link the kernel does and more: name by name from `/`,
 *  or from `from` if relative, a link read before a later `..` applies, each link once, a loop left
 *  as it stands. A path is its bytes as Latin-1, so a target not in UTF-8 is walked as it is. Each
 *  name of where the walk ends is in `from`, `path` or a target. */
function leadsTo(path: string, from = "/"): [string[], string] {
  const rest: (string | null)[] = Buffer.from(path).toString("latin1").split("/").reverse();
  const [targets, seen] = [[] as string[], new Map<string, string | null>()];
  let at = path.startsWith("/") ? "/" : from;
  for (let name = rest.pop(); name !== undefined; name = rest.pop()) {
    // `null` comes after the names of a link's target, before the link: it leads to `at`.
    if (name === null) seen.set(String(rest.pop()), at);
    if (name === "..") at = dirname(at);
    if (name === null || name === "" || name === "." || name === "..") continue;
    const link = join(at, name);
    // A link met again leads where it led; one met while it is walked is a loop, left as it is.
    if (seen.has(link)) at = seen.get(link) ?? link;
    else
      try {
        const to = readlinkSync(Buffer.from(link, "latin1"), "latin1");
        targets.push(to);
        seen.set(link, null);
        rest.push(link, null, ...to.split("/").reverse());
        if (to.startsWith("/")) at = "/";
      } catch {
        at = link;
      }
  }
  return [targets, at];
}

/** Each of `texts`, and after its `=`, as given and with each link's target along the path it
 *  names; a relative one from where `cwd` leads, with 40 links of its own, as the kernel walks it. */
export function named(texts: readonly string[], cwd: string): string {
  const [, real] = leadsTo(cwd);
  return texts
    .flatMap((text) => [text, text.slice(text.indexOf("=") + 1)])
    .flatMap((text) => [text, ...leadsTo(text, real)[0]])
    .join("\n");
}

/** Adds the UUIDs at `paths` of `tree` to `ids`: in each name, file read and link's target. */
export function addIds(ids: Set<string>, root: string, tree: Tree, paths: string[]): void {
  for (const path of paths) {
    const [kind, full] = [tree.get(path)?.kind, join(root, path)];
    const bytes = kind === "file" ? capped(full) : undefined;
    const held = kind === "link" ? readlinkSync(full, "latin1") : (bytes?.toString("latin1") ?? "");
    for (const id of found(`${path}\n${held}`)) ids.add(id);
  }
}

/** The entries of `tree` whose bytes no scan or comparison reads: over the cap, or unreadable. */
export const notRead = (tree: Tree): string[] =>
  [...tree].filter(([, { digest }]) => digest === UNREAD).map(([path]) => path);

/** Adds to `ids` the UUIDs each of `sides` showed or wrote, for a later call on a chain. */
export function remember(ids: Set<string>, sides: readonly Side[]): void {
  for (const { root, before, after, stdout, stderr } of sides) {
    for (const id of found(`${stdout}\n${stderr}`)) ids.add(id);
    addIds(ids, root, after, touched(before, after));
  }
}

/** As `addIds` for what changed in `tmp`, a TMPDIR a side's calls all share and none compares;
 *  gives its entries not read. */
export function scanTmp(ids: Set<string>, trees: Map<string, Tree>, tmp: string): string[] {
  const after = snapshot(tmp, trees.get(tmp));
  addIds(ids, tmp, after, touched(trees.get(tmp) ?? new Map(), after));
  trees.set(tmp, after);
  return notRead(after);
}
