// #617 twin replay: the ids a call finds keep their value when compared, so finding more only makes
// calls differ. A UUID is matched with no boundary, as it may sit next to `_`, a letter or a hex
// digit in a name, a link's target or a binary file. A link in a copy is read, never followed.
import { existsSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import type { Side } from "./compare.ts";
import { capped, OVER, snapshot, touched, type Tree } from "./tree.ts";

const FOUND = /[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}/giu;

/** The UUIDs in `text`, in lower case. */
export const found = (text: string): string[] =>
  [...text.matchAll(FOUND)].map(([id]) => id.toLowerCase());

/** Each link's target from `at` on, up to 40 and dangling too, then where `at` leads past them. */
function leadsTo(at: string, hops = 40): string[] {
  let to: string;
  try {
    to = readlinkSync(at);
  } catch {
    return existsSync(at) ? [realpathSync(at)] : [];
  }
  return [to, ...(hops > 1 ? leadsTo(resolve(dirname(at), to), hops - 1) : [])];
}

/** Each of `texts`, and after its `=`, as given and as the path it leads to from `cwd`. */
export const named = (texts: readonly string[], cwd: string): string =>
  texts
    .flatMap((text) => [text, text.slice(text.indexOf("=") + 1)])
    .flatMap((text) => [text, ...leadsTo(resolve(cwd, text))])
    .join("\n");

/** Adds the UUIDs at `paths` (names, files, link targets) to `ids`; gives those over the cap. */
export function addIds(ids: Set<string>, root: string, tree: Tree, paths: string[]): string[] {
  const skipped: string[] = [];
  for (const path of paths) {
    const [kind, full] = [tree.get(path)?.kind, join(root, path)];
    const bytes = kind === "file" ? capped(full) : undefined;
    if (kind === "file" && bytes === undefined) skipped.push(path);
    const held = kind === "link" ? readlinkSync(full) : (bytes?.toString("latin1") ?? "");
    for (const id of found(`${path}\n${held}`)) ids.add(id);
  }
  return skipped;
}

/** The files of `tree` over the cap, which neither a scan nor a comparison reads. */
export const overCap = (tree: Tree): string[] =>
  [...tree].filter(([, { digest }]) => digest === OVER).map(([path]) => path);

/** Adds to `ids` the UUIDs each of `sides` showed or wrote, for a later call on a chain. */
export const remember = (ids: Set<string>, sides: readonly Side[]): string[] =>
  sides.flatMap(({ root, before, after, stdout, stderr }) => {
    for (const id of found(`${stdout}\n${stderr}`)) ids.add(id);
    return addIds(ids, root, after, touched(before, after));
  });

/** As `addIds` for what changed in `tmp`, a TMPDIR a side's calls all share and none compares. */
export function scanTmp(ids: Set<string>, trees: Map<string, Tree>, tmp: string): string[] {
  const after = snapshot(tmp, trees.get(tmp));
  const skipped = addIds(ids, tmp, after, touched(trees.get(tmp) ?? new Map(), after));
  trees.set(tmp, after);
  return skipped;
}
