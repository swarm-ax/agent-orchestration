// Compare the checkout and its actual object stores, not the files Git says it wrote.
import { createHash } from "node:crypto";
import {
  existsSync,
  realpathSync,
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
} from "node:fs";
import { join, resolve } from "node:path";

type Stamp = { identity: string; hash: string; mtime: bigint; ctime: bigint; refresh: boolean };
type Inventory = Map<string, Stamp>;

function addAlternates(roots: Set<string>, store: string) {
  const alternates = join(store, "info/alternates");
  if (existsSync(alternates))
    for (const line of readFileSync(alternates, "utf8").split("\n")) {
      if (!line || line.startsWith("#")) continue;
      if (line.startsWith('"')) throw Error("Supply unquoted frozen alternate paths");
      roots.add(realpathSync(resolve(store, line)));
    }
}

export function inventory(repo: string, shared: readonly string[], before?: Inventory): Inventory {
  const files: Inventory = new Map();
  const roots = new Set([repo, ...shared]);
  for (const root of roots) {
    const store = root === repo ? join(repo, ".git/objects") : root;
    addAlternates(roots, store);
    const paths = ["", ...readdirSync(root, { recursive: true, encoding: "utf8" })];
    const names = new Set(paths.map((path) => join(root, path)));
    for (const path of names) {
      const stat = lstatSync(path, { bigint: true });
      const identity = [stat.dev, stat.ino, stat.mode, stat.uid, stat.gid, stat.size].join(":");
      const { mtimeNs: mtime, ctimeNs: ctime } = stat;
      const prior = before?.get(path);
      const name = path.slice(store.length + 1);
      const refresh =
        stat.isFile() &&
        path.startsWith(store + "/") &&
        (/^[a-f0-9]{2}\/(?:[a-f0-9]{38}|[a-f0-9]{62})$/u.test(name) ||
          (/^pack\/pack-(?:[a-f0-9]{40}|[a-f0-9]{64})\.pack$/u.test(name) &&
            !names.has(path.slice(0, -5) + ".mtimes")));
      let hash = "";
      if (prior && prior.identity === identity && prior.ctime === ctime && prior.mtime === mtime)
        hash = prior.hash;
      else if (stat.isSymbolicLink()) hash = readlinkSync(path);
      else if (stat.isFile()) hash = createHash("sha256").update(readFileSync(path)).digest("hex");
      else if (!stat.isDirectory()) throw Error("Unsupported fixture file");
      files.set(path, { identity, hash, mtime, ctime, refresh });
    }
  }
  return files;
}

export function changes(
  before: Inventory,
  after: Inventory,
): { packed: boolean; loose: boolean; checkout: boolean } {
  let packed = false,
    loose = false,
    checkout = false;
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(path),
      b = after.get(path);
    if (
      a &&
      b &&
      a.identity === b.identity &&
      a.hash === b.hash &&
      ((a.mtime === b.mtime && a.ctime === b.ctime) ||
        (a.refresh && b.refresh && b.mtime > a.mtime && b.ctime >= a.ctime))
    )
      continue;
    if (path.includes("/pack/") || path.endsWith("/pack")) packed = true;
    else if (path.includes("/objects/") || path.endsWith("/objects")) loose = true;
    else checkout = true;
  }
  return { packed, loose, checkout };
}
