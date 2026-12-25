// #617 twin replay: the ids a call finds keep their value when compared, so finding more only makes
// calls differ. A UUID is matched with no boundary, as it may sit next to `_`, a letter or a hex
// digit in a name, a link's target or a binary file. A link is read, never followed.
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";

import type { Side } from "./compare.ts";
import { snapshot, touched, type Tree } from "./tree.ts";

const FOUND = /[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}/giu;
/** The most bytes of one file the scan reads, about half of V8's longest string. */
const CAP = 256 * 2 ** 20;

/** The UUIDs in `text`, in lower case. */
export const found = (text: string): string[] =>
  [...text.matchAll(FOUND)].map(([id]) => id.toLowerCase());

const leadsTo = (path: string): string => (existsSync(path) ? realpathSync(path) : "");

/** Each of `texts`, and after its `=`, as given and as the path it leads to from `cwd`. */
export const named = (texts: readonly string[], cwd: string): string =>
  texts
    .flatMap((text) => [text, text.slice(text.indexOf("=") + 1)])
    .flatMap((text) => [text, leadsTo(resolve(cwd, text))])
    .join("\n");

/** Adds the UUIDs at `paths` (names, files, link targets) to `ids`; gives the files over `CAP`. */
export function addIds(ids: Set<string>, root: string, tree: Tree, paths: string[]): string[] {
  const skipped: string[] = [];
  for (const path of paths) {
    const [kind, full] = [tree.get(path)?.kind, join(root, path)];
    const big = kind === "file" && lstatSync(full).size > CAP;
    if (big) skipped.push(path);
    const link = () => (kind === "link" ? readlinkSync(full) : "");
    const held = kind === "file" && !big ? readFileSync(full, "latin1") : link();
    for (const id of found(`${path}\n${held}`)) ids.add(id);
  }
  return skipped;
}

/** The files at `paths` of `tree` over `CAP`, which neither a scan nor a comparison reads. */
export const tooBig = (root: string, tree: Tree, paths: string[]): string[] =>
  paths.filter((path) => tree.get(path)?.kind === "file" && lstatSync(join(root, path)).size > CAP);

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
