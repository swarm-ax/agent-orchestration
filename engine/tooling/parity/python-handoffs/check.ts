/**
 * Python-handoff ratchet: every file under `src/` that can hand work back to Python belongs to one
 * batch in `batches/`. It blocks on an unowned or twice-claimed handoff and on a `"done": true`
 * batch that still has one; a total above the git base and a 0-site batch without `"done": true`
 * only warn. No counter is stored: the base total comes from git, so porting never edits a file
 * here. `--summary` lists each batch.
 */
import { execFileSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { scanActionErrors } from "./action-errors.ts";
import { countHandoffs } from "./scan.ts";

const SOURCE = /^src\/.*(?<!\.test)\.ts$/u;
const HERE = "tooling/parity/python-handoffs";

export type Batch = {
  file: string;
  batch: string;
  owner: string;
  paths: string[];
  done?: boolean;
};

/**
 * `dir/file.ts`, `dir/`, `dir/*` or `name*`: anything else would silently match no file. No segment
 * is empty, `.` or `..`, or holds whitespace, a control character, `\` or `*`; the first has no `:`.
 */
const CANONICAL =
  /^(?!\.{1,2}(?:[/*]|$))[^\s\p{Cc}\\*/:]+(?:\/(?!\.{1,2}(?:[/*]|$))[^\s\p{Cc}\\*/]+)*(?:\/\*?|\*)?$/u;

function invalidManifest(data: unknown): string | undefined {
  const text = (value: unknown) => typeof value === "string" && value !== "";
  if (typeof data !== "object" || data === null) return "needs a JSON object";
  const { batch, owner, paths, done } = data as Record<string, unknown>;
  if (!text(batch)) return '"batch" must be a non-empty string';
  if (!text(owner)) return '"owner" must be a non-empty string';
  if (!Array.isArray(paths) || paths.length === 0 || !paths.every(text))
    return '"paths" must be a non-empty array of non-empty strings';
  const odd = (paths as string[]).find((path) => !CANONICAL.test(path));
  if (odd !== undefined)
    return `"paths" entry ${JSON.stringify(odd)} must be a path under engine/src written with "/", without "." or ".." segments, with "*" only as the last character`;
  if (done !== undefined && typeof done !== "boolean") return '"done" must be true or false';
  return undefined;
}

export function readBatches(engineRoot: string): Batch[] {
  const cwd = join(engineRoot, HERE, "batches");
  return globSync("*.json", { cwd })
    .sort()
    .map((file) => {
      const name = `engine/${HERE}/batches/${file}`;
      let data: unknown;
      try {
        data = JSON.parse(readFileSync(join(cwd, file), "utf8"));
      } catch {
        throw new Error(`${name}: not valid JSON; action: fix the syntax in that file`);
      }
      const problem = invalidManifest(data);
      if (problem !== undefined) throw new Error(`${name}: ${problem}; action: edit that file`);
      return { ...(data as Omit<Batch, "file">), file };
    });
}

/** The longest matching path wins; `dir/` and `name*` match by prefix, anything else exactly. */
export function claimsOf(
  path: string,
  batches: readonly Batch[],
): Array<{ batch: Batch; pattern: string }> {
  let best = 0;
  let claims: Array<{ batch: Batch; pattern: string }> = [];
  for (const batch of batches) {
    for (const pattern of batch.paths) {
      const prefix = pattern.endsWith("*") ? pattern.slice(0, -1) : pattern;
      const prefixed = pattern.endsWith("*") || pattern.endsWith("/");
      if (prefix.length < best || !(prefixed ? path.startsWith(prefix) : path === prefix)) continue;
      if (prefix.length > best) claims = [];
      best = prefix.length;
      // Equivalent spellings in one manifest are one claim.
      if (!claims.some((claim) => claim.batch === batch)) claims.push({ batch, pattern });
    }
  }
  return claims;
}

/** Filesystem results as `/` paths, the form Git and the manifests use, limited to sources. */
export function sourcePaths(found: readonly string[]): string[] {
  return found
    .map((path) => path.replaceAll("\\", "/"))
    .filter((path) => SOURCE.test(path))
    .sort();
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
    const name = base.replace(/^origin\//u, "");
    const fetch = `git fetch origin ${name === base ? base : `${name}:refs/remotes/${base}`}`;
    const shallow = git(root, ["rev-parse", "--is-shallow-repository"]).trim() === "true";
    throw new Error(
      shallow
        ? `no merge base with ${base} in a shallow clone; action: git fetch --unshallow origin && ${fetch}`
        : `no merge base with ${base}; action: ${fetch}`,
    );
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
  const sources = new Map<string, string>();
  const head = new Map<string, number>();
  for (const path of sourcePaths(globSync("src/**/*.ts", { cwd: engineRoot }))) {
    const source = readFileSync(join(engineRoot, path), "utf8");
    sources.set(path, source);
    const count = countHandoffs(path, source);
    if (count > 0) head.set(path, count);
  }
  const batches = readBatches(engineRoot);
  const rows: Row[] = batches.map((batch) => ({ batch, count: 0, delta: 0, live: [] }));
  const claimed = (path: string) => claimsOf(path.slice("src/".length), batches);
  const rowsOf = (path: string) => {
    const owners = claimed(path).map((claim) => claim.batch);
    return rows.filter((row) => owners.includes(row.batch));
  };
  const errors: string[] = [];
  const { all, hidden } = scanActionErrors(sources);
  const warnings = hidden.map(
    ({ path, line }) =>
      `warning: ${path}:${line}: action error can hand off to Python; action: return a native refusal or use an explicit deferral at the throw site`,
  );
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
        : `${path}: claimed by ${claimed(path)
            .map((claim) => `${claim.batch.file} "${claim.pattern}"`)
            .join(" and ")}; action: keep only one of those patterns under engine/${HERE}/batches/`,
    );
  }
  for (const { batch, count, live } of rows) {
    if (batch.done === true && count > 0) {
      errors.push(
        `engine/${HERE}/batches/${batch.file}: marked "done" but ${count} Python handoff(s) remain in ${live.join(", ")}; action: answer them natively in those files, or remove "done" from that batch file`,
      );
    } else if (batch.done !== true && count === 0) {
      warnings.push(
        `warning: engine/${HERE}/batches/${batch.file}: 0 Python handoff(s) remain; action: add "done": true to engine/${HERE}/batches/${batch.file}`,
      );
    }
  }
  const total = [...head.values()].reduce((sum, count) => sum + count, 0);
  const audit =
    all.length === 0
      ? ""
      : `; ${hidden.length} hidden handoff(s) among ${all.length} action error(s)`;
  const size = `${total} handoff sites in ${head.size} files${audit}`;
  let changes: ReturnType<typeof changesSince>;
  try {
    changes = changesSince(engineRoot, base, head);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      errors,
      warnings: [...warnings, `warning: Python handoff growth not compared: ${reason}`],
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
  if (delta > 0)
    warnings.push(
      `warning: Python handoffs grew by ${delta} (${total - delta} to ${total}) in ${grown.join(", ") || "unowned paths"}; details: node engine/${HERE}/check.ts --summary`,
    );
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
