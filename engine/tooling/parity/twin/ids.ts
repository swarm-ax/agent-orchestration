// #617 twin replay: the ids a call finds keep their value when compared, so finding more only makes
// calls differ. A UUID is matched with no boundary, as it may sit next to `_`, a letter or a hex
// digit in a name, a link's target or a binary file. A link in a copy is read, never followed.
import { readlinkSync } from "node:fs";
import { dirname, join } from "node:path";

import type { Binds } from "./box.ts";
import type { Side } from "./compare.ts";
import { capped, snapshot, touched, UNREAD, type Tree } from "./tree.ts";

const FOUND = /[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}/giu;

/** The UUIDs in `text`, in lower case. */
export const found = (text: string): string[] =>
  [...text.matchAll(FOUND)].map(([id]) => id.toLowerCase());

/** No link has an empty target, so this stands for no entry, and none below it. */
const NOTHING = "";

/** The target of the link at `link` as a box with `binds` (in Latin-1) shows it, in the copy the
 *  last bind over it mounts: null for an entry that is no link, `NOTHING` where no entry is, and
 *  undefined when the read failed otherwise, as for a whole path the kernel refuses as too long. */
function readIn(link: string, binds: Binds): string | null | undefined {
  const [at, from] = binds.findLast(([to]) => link === to || link.startsWith(`${to}/`)) ?? ["", ""];
  try {
    return readlinkSync(Buffer.from(from + link.slice(at.length), "latin1"), "latin1");
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return code === "EINVAL" ? null : code === "ENOENT" || code === "ENOTDIR" ? NOTHING : undefined;
  }
}

/** Each link's target along `path`, a dangling one too, and where the walk ends, as Python's
 *  `realpath` walks it in a box with `binds`, which follows every link the kernel does and more:
 *  name by name from `/`, or from `from` if relative, a link read before a later `..` applies, each
 *  link once, a loop left as it stands. A path is its bytes as Latin-1, so a target not in UTF-8 is
 *  walked as it is. Each name of where the walk ends is in `from`, `path` or a target. Undefined
 *  when a read failed. */
function leadsTo(path: string, binds: Binds, from = "/"): [string[], string] | undefined {
  const rest: (string | null)[] = Buffer.from(path).toString("latin1").split("/").reverse();
  const [targets, seen] = [[] as string[], new Map<string, string | null>()];
  // Below `gone` no entry is, so no name there is read; no path holds NUL.
  let [at, gone] = [path.startsWith("/") ? "/" : from, "\0"];
  for (let name = rest.pop(); name !== undefined; name = rest.pop()) {
    // `null` comes after the names of a link's target, before the link: it leads to `at`.
    if (name === null) seen.set(String(rest.pop()), at);
    if (name === "..") at = dirname(at);
    if (name === null || name === "" || name === "." || name === "..") continue;
    const link = join(at, name);
    // A link met again leads where it led; one met while it is walked is a loop, left as it is.
    // No entry is below where none is, nor has a name over 255 bytes, as the kernel finds.
    const below = `${at}/`.startsWith(gone);
    const to = seen.has(link) || below ? null : name.length > 255 ? NOTHING : readIn(link, binds);
    if (to === undefined) return undefined;
    if (to === NOTHING) gone = `${link}/`;
    if (to === null || to === NOTHING) at = seen.get(link) ?? link;
    else {
      targets.push(to);
      seen.set(link, null);
      rest.push(link, null, ...to.split("/").reverse());
      if (to.startsWith("/")) at = "/";
    }
  }
  return [targets, at];
}

/** Each of `texts`, and after its `=`, as given and with each link's target along the path it
 *  names in each box of `views`; a relative one from where `cwd` leads there. Undefined when a walk
 *  failed. */
export function named(
  texts: readonly string[],
  cwd: string,
  views: readonly Binds[],
): string | undefined {
  const words = texts.flatMap((text) => [text, text.slice(text.indexOf("=") + 1)]);
  const [shown, latin1] = [[...words], (at: string) => Buffer.from(at).toString("latin1")];
  for (const view of views) {
    const binds = view.map(([at, from]) => [latin1(at), latin1(from)] as const);
    const real = leadsTo(cwd, binds)?.[1];
    if (real === undefined) return undefined;
    for (const word of words) {
      const walked = leadsTo(word, binds, real);
      if (walked === undefined) return undefined;
      shown.push(...walked[0]);
    }
  }
  return shown.join("\n");
}

/** Adds the UUIDs at `paths` of `tree` to `ids`: in each name, file read and link's target; gives
 *  each file it could not read whole. */
export function addIds(ids: Set<string>, root: string, tree: Tree, paths: string[]): string[] {
  const short: string[] = [];
  for (const path of paths) {
    const [kind, full] = [tree.get(path)?.kind, join(root, path)];
    const bytes = kind === "file" ? capped(full) : undefined;
    if (kind === "file" && bytes === undefined) short.push(path);
    const held = kind === "link" ? readlinkSync(full, "latin1") : (bytes?.toString("latin1") ?? "");
    for (const id of found(`${path}\n${held}`)) ids.add(id);
  }
  return short;
}

/** The entries of `tree` whose bytes no scan or comparison reads: over the cap, or unreadable. */
export const notRead = (tree: Tree): string[] =>
  [...tree].filter(([, { digest }]) => digest === UNREAD).map(([path]) => path);

/** Adds to `ids` the UUIDs each of `sides` showed or wrote, for a later call on a chain; gives
 *  each file it could not read whole. */
export function remember(ids: Set<string>, sides: readonly Side[]): string[] {
  return sides.flatMap(({ root, before, after, stdout, stderr }) => {
    for (const id of found(`${stdout}\n${stderr}`)) ids.add(id);
    return addIds(ids, root, after, touched(before, after));
  });
}

/** As `addIds` for what changed in `tmp`, a TMPDIR a side's calls all share and none compares;
 *  gives its entries not read. */
export function scanTmp(ids: Set<string>, trees: Map<string, Tree>, tmp: string): string[] {
  const after = snapshot(tmp, trees.get(tmp));
  const short = addIds(ids, tmp, after, touched(trees.get(tmp) ?? new Map(), after));
  trees.set(tmp, after);
  return [...notRead(after), ...short];
}
