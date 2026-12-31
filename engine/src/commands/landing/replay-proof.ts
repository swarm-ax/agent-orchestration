// What plain reads prove about a replay, without running it. `undefined` leaves it to Git.
import type * as rev from "../review/entry.ts";

type Range = { base: string; head: string };

type Changes = ReadonlyMap<string, string>;
export function changes(git: rev.Git, from: string, to: string): Changes | undefined {
  const result = git([
    "diff-tree",
    "-r",
    "--no-commit-id",
    "--no-renames",
    "--raw",
    "--no-abbrev",
    "--ignore-submodules=none",
    "-z",
    from,
    to,
    "--",
  ]);
  if (result.code !== 0 || result.stdout.includes("\uFFFD") || result.stdout.includes("\r"))
    return undefined;
  const fields = result.stdout.split("\0");
  if (fields.pop() !== "" || fields.length % 2) return undefined;
  const paths = new Map<string, string>();
  for (let i = 0; i < fields.length; i += 2) {
    const path = fields[i + 1] ?? "";
    if (!path) return undefined;
    paths.set(path, fields[i] ?? "");
  }
  return paths;
}

/** Whether Git merges the path without a custom driver, which merge-file would ignore. */
export function plainMerge(git: rev.Git, old: Range, next: Range, path: string): boolean {
  for (const source of ["", next.base, old.head, next.head]) {
    const flags = source === "" ? [] : ["--source=" + source];
    const attr = git(["check-attr", ...flags, "-z", "merge", "--", path]);
    const prefix = path + "\0merge\0";
    // An explicit text driver can be overridden in Git config.
    if (attr.code === 0 && attr.stdout === prefix + "text\0") {
      const driver = git(["config", "--get", "merge.text.driver"]);
      if (driver.code === 1 && driver.stderr === "") continue;
    }
    if (
      attr.code !== 0 ||
      (attr.stdout !== prefix + "unspecified\0" && attr.stdout !== prefix + "set\0")
    )
      return false;
  }
  return true;
}

const status = (raw = "") => raw.split(" ").at(-1) ?? "";
const having = (paths: Changes, kind: string): string[] =>
  Array.from(paths.keys()).filter((path) => status(paths.get(path)) === kind);
const parents = (path: string): string[] =>
  path.split("/").flatMap((_, i, parts) => (i > 0 ? [parts.slice(0, i).join("/")] : []));

type Side = { readonly from: string; readonly tip: string; readonly paths: Changes };
type Renames = { readonly open: readonly string[]; readonly conflict: boolean };
/** The old paths of the renames on one side, if Git can tell. */
function moves(git: rev.Git, { from, tip }: Side): string[] | undefined {
  const flags = ["-r", "--no-commit-id", "-M50%", "-l0", "--diff-filter=R", "--name-status", "-z"];
  const pairs = git(["diff-tree", ...flags, from, tip, "--"]);
  return pairs.code === 0 ? pairs.stdout.split("\0").filter((_, i) => i % 3 === 1) : undefined;
}
/** The paths that a rename on `side` may decide, and whether one surely conflicts. ORT follows a
 * rename only for a path that the other side changed, or for a file that the other side added to a
 * directory that the renaming side emptied. */
function renames(git: rev.Git, side: Side, across: Side): Renames {
  const other = across.paths;
  const none = { open: [], conflict: false };
  const [gone, added] = [having(side.paths, "D"), having(side.paths, "A")];
  if (gone.length === 0 || added.length === 0) return none;
  const incoming = having(other, "A");
  const wanted = new Set(incoming.flatMap(parents));
  const emptied = new Set(
    Array.from(new Set(gone.flatMap(parents))).filter(
      (dir) =>
        wanted.has(dir) && git(["cat-file", "-t", side.tip + ":" + dir]).text.trim() !== "tree",
    ),
  );
  if (!gone.some((path) => other.has(path)) && emptied.size === 0) return none;
  const moved = moves(git, side);
  if (moved?.length === 0) return none;
  // Moved here and deleted there is a conflict, unless the other side may have moved it too.
  const lost = (moved ?? []).filter((path) => status(other.get(path)) === "D");
  const theirs = lost.length > 0 ? moves(git, across) : [];
  // Both files directly in the emptied directory: Git asks where the new one belongs.
  const homes = new Set(
    (moved ?? []).map((path) => parents(path).at(-1)).filter((dir) => emptied.has(dir ?? "")),
  );
  const homeless = incoming.some((path) => homes.has(parents(path).at(-1)));
  return {
    open: [...gone, ...added, ...incoming.filter((p) => parents(p).some((d) => emptied.has(d)))],
    conflict:
      (lost.length > 0 && theirs?.length === 0) || (homeless && having(other, "D").length === 0),
  };
}
/** Whether the file at `target` has exactly these bytes, if it can be read. */
export function holds(git: rev.Git, target: string, bytes: Uint8Array): boolean | undefined {
  const blob = git(["cat-file", "blob", target]);
  if (blob.code !== 0) return undefined;
  const found = blob.stdoutBytes;
  return found.length === bytes.length && found.every((byte, i) => byte === bytes[i]);
}
// Git knows this object without storing it. Two additions merge as edits of an empty file.
const EMPTY_BLOB = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";
/** Whether a file that both sides edited has the merged content and mode. ORT uses histogram. */
function merged(git: rev.Git, left: string, right: string, actual: string, target: string) {
  const [from = "", ours = "", base = "", mine = ""] = left.split(" ");
  const [, theirs = "", , yours = ""] = right.split(" ");
  const kinds = status(left) + status(right);
  const files = [ours, theirs].every((mode) => mode.startsWith("100"));
  const edited = kinds === "MM" && from.startsWith(":100");
  if (!files || !(edited || (kinds === "AA" && ours === theirs))) return undefined;
  const flags = ["--diff-algorithm=histogram", "--object-id", "--stdout"];
  const result = git(["merge-file", ...flags, mine, edited ? base : EMPTY_BLOB, yours]);
  if (result.code > 0 && result.code <= 127) return false;
  if (result.code !== 0) return undefined;
  const mode = from === ":" + ours ? theirs : ours;
  if ((actual === "" ? ours : actual.split(" ")[1]) !== mode) return false;
  return holds(git, target, result.stdoutBytes);
}
/** The replay's answer when reads settle every path: only one side changed it, both made the same
 * change, or a plain content merge decides. One path that surely differs is enough for a no. */
export function proven(git: rev.Git, old: Range, next: Range): boolean | undefined {
  const upstream = changes(git, old.base, next.base);
  const patch = changes(git, old.base, old.head);
  const actual = changes(git, next.base, next.head);
  if (!upstream || !patch || !actual) return undefined;
  const [here, there] = [
    { from: old.base, tip: next.base, paths: upstream },
    { from: old.base, tip: old.head, paths: patch },
  ];
  const sides = [renames(git, here, there), renames(git, there, here)];
  const open = new Set(sides.flatMap((side) => side.open));
  const extra = (path: string) =>
    !patch.has(path) && !open.has(path) && (open.size === 0 || status(actual.get(path)) !== "A");
  if (Array.from(actual.keys()).some(extra)) return false;
  const known = Array.from(patch.keys()).filter((path) => !open.has(path));
  const both = known.filter((path) => upstream.has(path) && upstream.get(path) !== patch.get(path));
  // Git keeps the change of one side, and a change that both made leaves nothing to add.
  const kept = (path: string) => (upstream.has(path) ? undefined : patch.get(path));
  if (known.some((path) => !both.includes(path) && actual.get(path) !== kept(path))) return false;
  if (both.length === 0 && open.size === 0) return true;
  // Settings that change how Git merges content or follows directories.
  const keys =
    "^(merge[.](default|renormalize|renames|directoryrenames|renamelimit)|diff[.](algorithm|renames|renamelimit))$";
  if (git(["config", "--get-regexp", keys]).code !== 1) return undefined;
  if (sides.some((side) => side.conflict)) return false;
  const content = (path: string) => {
    const [left = "", right = ""] = [upstream.get(path), patch.get(path)];
    // An edit of a file that the other side deleted, where no rename explains the deletion.
    if ([status(left), status(right)].sort().join("") === "DM") return false;
    if (!plainMerge(git, old, next, path)) return undefined;
    return merged(git, left, right, actual.get(path) ?? "", next.head + ":" + path);
  };
  let same: boolean | undefined = open.size === 0 ? true : undefined;
  for (const path of both) {
    const found = content(path);
    if (found === false) return false;
    if (found === undefined) same = undefined;
  }
  return same;
}
