/**
 * Python-handoff ratchet: every file under `src/` that can hand work back to Python belongs to one
 * batch in `batches/`. It blocks on an unowned or twice-claimed handoff and on a `"done": true`
 * batch that still has one; a total above the git base only warns. No counter is stored: the base
 * total comes from git, so porting never edits a file here. `--summary` lists each batch.
 */
import { execFileSync } from "node:child_process";
import { globSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

/** Calls that hand off. A new helper name counts once, at the primitive in its body. */
const HANDOFF_CALLS = new Set([
  "conflictDefer",
  "Defer",
  "defer",
  "deferKeepingReason",
  "deferNow",
  "orDefer",
  "realpathOrDefer",
  "wrapDefer",
]);
// Cheap prefilter: a file without any of these cannot contain a site.
const MAY_HAND_OFF = /defer|python3|bridge\.py/iu;
const SOURCE = /^src\/.*(?<!\.test)\.ts$/u;
const HERE = "tooling/parity/python-handoffs";

type AstNode = { type: string; [key: string]: unknown };
type ParseSyncFn = (
  filename: string,
  sourceText: string,
) => { program: AstNode; errors: unknown[] };
export type Batch = {
  file: string;
  batch: string;
  owner: string;
  paths: string[];
  done?: boolean;
};

function loadParseSync(): ParseSyncFn {
  const knipPkg = realpathSync(
    join(import.meta.dirname, "../../../node_modules/knip/package.json"),
  );
  return (createRequire(knipPkg)("oxc-parser") as { parseSync: ParseSyncFn }).parseSync;
}

const parseSync = loadParseSync();

function isNode(value: unknown): value is AstNode {
  return (
    typeof value === "object" && value !== null && "type" in value && typeof value.type === "string"
  );
}

function calleeName(callee: unknown): unknown {
  if (!isNode(callee)) return undefined;
  if (callee.type === "Identifier") return callee.name;
  return callee.type === "MemberExpression" && isNode(callee.property)
    ? callee.property.name
    : undefined;
}

function isSite(node: AstNode): boolean {
  if (node.type === "CallExpression" || node.type === "NewExpression")
    return HANDOFF_CALLS.has(String(calleeName(node.callee)));
  if (node.type === "Literal")
    return (
      typeof node.value === "string" &&
      (node.value === "python3" || node.value.endsWith("bridge.py"))
    );
  if (node.type !== "Property" || !isNode(node.key) || !isNode(node.value)) return false;
  let value = node.value;
  while (isNode(value.expression)) value = value.expression;
  return (node.key.name === "status" || node.key.name === "kind") && value.value === "defer";
}

export function countHandoffs(file: string, source: string): number {
  if (!MAY_HAND_OFF.test(source)) return 0;
  const { program, errors } = parseSync(file, source);
  if (errors.length > 0) throw new Error(`cannot parse ${file}; action: pnpm -C engine typecheck`);
  let count = 0;
  const stack: unknown[] = [program];
  while (stack.length > 0) {
    const node = stack.pop();
    if (Array.isArray(node)) {
      for (const child of node) stack.push(child);
    } else if (typeof node === "object" && node !== null) {
      if (isNode(node) && isSite(node)) count++;
      for (const child of Object.values(node)) stack.push(child);
    }
  }
  return count;
}

export function readBatches(engineRoot: string): Batch[] {
  const cwd = join(engineRoot, HERE, "batches");
  return globSync("*.json", { cwd })
    .sort()
    .map((file) => {
      const data = JSON.parse(readFileSync(join(cwd, file), "utf8")) as Partial<Batch>;
      const { batch = "", owner = "", paths, done = false } = data;
      if (batch === "" || owner === "" || !Array.isArray(paths))
        throw new Error(
          `${HERE}/batches/${file}: needs non-empty "batch", "owner" and a "paths" array`,
        );
      return { file, batch, owner, paths, done };
    });
}

/** The longest matching path wins; `dir/` and `name*` match by prefix, anything else exactly. */
export function ownersOf(path: string, batches: readonly Batch[]): Batch[] {
  let best = 0;
  let owners: Batch[] = [];
  for (const batch of batches) {
    for (const pattern of batch.paths) {
      const prefix = pattern.endsWith("*") ? pattern.slice(0, -1) : pattern;
      const prefixed = pattern.endsWith("*") || pattern.endsWith("/");
      if (prefix.length < best || !(prefixed ? path.startsWith(prefix) : path === prefix)) continue;
      if (prefix.length > best) owners = [];
      best = prefix.length;
      owners.push(batch);
    }
  }
  return owners;
}

function git(root: string, args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function mergeBase(root: string, base: string): string {
  try {
    return git(root, ["merge-base", base, "HEAD"]).trim();
  } catch {
    throw new Error(`no merge base with ${base}; action: git fetch origin main`);
  }
}

/** Per-file site changes against the merge base, for files that differ from it. */
function changesSince(
  engineRoot: string,
  base: string,
  head: ReadonlyMap<string, number>,
): Array<{ path: string; delta: number }> {
  const commit = mergeBase(engineRoot, base);
  const list = (args: readonly string[]) => git(engineRoot, args).split("\0").filter(Boolean);
  const changed = new Set([
    ...list(["diff", "--name-only", "--no-renames", "--relative", "-z", commit, "--", "src"]),
    ...list(["ls-files", "--others", "--exclude-standard", "-z", "--", "src"]),
  ]);
  const inBase = new Set(list(["ls-tree", "-r", "--name-only", "-z", commit, "--", "src"]));
  return [...changed]
    .filter((path) => SOURCE.test(path))
    .map((path) => {
      const before = inBase.has(path)
        ? countHandoffs(path, git(engineRoot, ["show", `${commit}:./${path}`]))
        : 0;
      return { path, delta: (head.get(path) ?? 0) - before };
    })
    .filter((change) => change.delta !== 0);
}

type Row = { batch: Batch; count: number; delta: number; live: string[] };

export function checkHandoffs(
  engineRoot: string,
  base: string,
): { errors: string[]; warnings: string[]; rows: Row[]; summary: string } {
  const head = new Map<string, number>();
  for (const path of globSync("src/**/*.ts", { cwd: engineRoot }).sort()) {
    if (!SOURCE.test(path)) continue;
    const count = countHandoffs(path, readFileSync(join(engineRoot, path), "utf8"));
    if (count > 0) head.set(path, count);
  }
  const batches = readBatches(engineRoot);
  const rows: Row[] = batches.map((batch) => ({ batch, count: 0, delta: 0, live: [] }));
  const rowsOf = (path: string) => {
    const owners = ownersOf(path.slice("src/".length), batches);
    return rows.filter((row) => owners.includes(row.batch));
  };
  const errors: string[] = [];
  for (const [path, count] of head) {
    const owners = rowsOf(path);
    for (const row of owners) {
      row.count += count;
      row.live.push(path);
    }
    if (owners.length === 1) continue;
    errors.push(
      owners.length === 0
        ? `${path}: ${count} Python handoff(s) with no batch and owner; action: add "${path.slice(4)}" to "paths" in engine/${HERE}/batches/<batch>.json`
        : `${path}: claimed by ${owners.map((o) => o.batch.file).join(" and ")}; action: keep that path in only one of them under engine/${HERE}/batches/`,
    );
  }
  for (const { batch, count, live } of rows) {
    if (batch.done !== true || count === 0) continue;
    errors.push(
      `engine/${HERE}/batches/${batch.file}: marked "done" but ${count} Python handoff(s) remain in ${live.join(", ")}; action: answer them natively in those files, or remove "done" from that batch file`,
    );
  }
  const total = [...head.values()].reduce((sum, count) => sum + count, 0);
  const size = `${total} handoff sites in ${head.size} files`;
  let changes: ReturnType<typeof changesSince>;
  try {
    changes = changesSince(engineRoot, base, head);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      errors,
      warnings: [`warning: Python handoff growth not compared: ${reason}`],
      rows,
      summary: `${size}, base unavailable`,
    };
  }
  let delta = 0;
  for (const change of changes) {
    delta += change.delta;
    for (const row of rowsOf(change.path)) row.delta += change.delta;
  }
  const grown = rows
    .filter((row) => row.delta > 0)
    .map((row) => `${row.batch.file.replace(/\.json$/u, "")} +${row.delta}`);
  const warnings =
    delta > 0
      ? [
          `warning: Python handoffs grew by ${delta} (${total - delta} to ${total}) in ${grown.join(", ") || "unowned paths"}; details: node engine/${HERE}/check.ts --summary`,
        ]
      : [];
  return { errors, warnings, rows, summary: `${size}, ${delta} against base` };
}

if (import.meta.main) {
  const base = process.env["CANDIDATE_BASE"] ?? "";
  try {
    const { errors, warnings, rows, summary } = checkHandoffs(
      join(import.meta.dirname, "../../.."),
      base === "" || /^0+$/u.test(base) ? "origin/main" : base,
    );
    if (process.argv.includes("--summary"))
      for (const { batch, count, delta } of rows)
        console.log(
          `${batch.file.replace(/\.json$/u, "")} (${batch.owner}): ${count} site(s), ${delta} against base${batch.done === true ? ", done" : ""}`,
        );
    for (const warning of warnings) console.error(warning);
    for (const error of errors) console.error(`python-handoffs: ${error}`);
    console.log(`python-handoffs: ${summary}`);
    if (errors.length > 0) process.exitCode = 1;
  } catch (error) {
    console.error(`python-handoffs: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
