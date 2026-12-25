import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

export interface CommandCase {
  command: string;
  args: readonly string[];
  expectedExit: number;
  expectOutput: string;
  env?: Readonly<Record<string, string>>;
  stdin?: string;
  cwd?: string;
  expectHomeFiles?: readonly string[];
  xfail?: ReturnType<typeof xf>;
}

const DISPATCH = {
  exit: 1,
  stdout: "",
  stderr: "Cannot run Python dispatcher: spawn python3 ENOENT\n",
};
const xf = (reason: string, hybridStage: number | null, hybridDefer: string) => ({
  reason,
  ...DISPATCH,
  hybridStage,
  hybridDefer,
});
const ASSETS_XF = xf("missing assets.yaml (#618 comment 8067915324, lane 5)", 1, "other");
const DISPATCH_XF = xf("not in released bundle until 0.145.0 (#1976)", null, "stage not approved");
const TOP_ONLY = new Set(["node_modules", ".git"]);
const LOG_ARGS =
  "--event friction --ref smoke-1 --category tool-economy --severity P3 --note clean --unlinked --ledger {ledger}".split(
    " ",
  );

// Single table so extending the pre-5b list is a one-line change.
export const COMMANDS: readonly CommandCase[] = [
  {
    command: "log",
    args: LOG_ARGS,
    expectedExit: 0,
    expectOutput: "",
    expectHomeFiles: ["ledger.jsonl"],
    xfail: ASSETS_XF,
  },
  { command: "check", args: [], expectedExit: 0, expectOutput: "", xfail: ASSETS_XF },
  { command: "item", args: ["--help"], expectedExit: 0, expectOutput: "usage: orch.py item" },
  {
    command: "dispatch-check",
    args: ["--ref", "smoke-1"],
    expectedExit: 1,
    expectOutput: "action:",
    xfail: DISPATCH_XF,
  },
  {
    command: "select",
    args: [],
    expectedExit: 2,
    expectOutput: "orch.py select: error: the following arguments are required:",
    env: { AO_ENGINE: "ts", AO_NATIVE: "0" },
  },
  // pending: gap owner lane N (#618 comment 8067915324) — probe --init, tick, review-round --help, land-check --help
];

function snap(
  root: string,
  skip: ReadonlySet<string>,
  maxDepth: number,
  out: Map<string, string>,
  depth = 0,
): void {
  if (skip.has(root) || !existsSync(root)) return;
  if (out.size >= 100_000) throw new Error(`snapshot cap exceeded (100000) at ${root}`);
  let entries;
  try {
    const info = lstatSync(root);
    const kind = info.isDirectory() ? "d" : info.isSymbolicLink() ? "l" : "f";
    out.set(root, `${kind}:${info.mode}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`);
    if (kind !== "d" || depth >= maxDepth) return;
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries)
    snap(join(root, e.name), skip, TOP_ONLY.has(e.name) ? depth + 1 : maxDepth, out, depth + 1);
}

export function snapshotAll(
  roots: readonly string[],
  realHome: string | undefined,
  skip: ReadonlySet<string>,
): { map: Map<string, string>; error?: string } {
  const map = new Map<string, string>();
  try {
    for (const r of [...roots, ...(realHome !== undefined && realHome !== "" ? [realHome] : [])])
      snap(r, skip, 6, map);
    return { map };
  } catch (error) {
    return { map, error: error instanceof Error ? error.message : String(error) };
  }
}

export const diffMaps = (a: Map<string, string>, b: Map<string, string>): string[] =>
  [...new Set([...a.keys(), ...b.keys()])].filter((k) => a.get(k) !== b.get(k)).toSorted();
export const firstLine = (s: string): string =>
  (s.split(/\r?\n/u).find((p) => p.trim() !== "") ?? "").trim().slice(0, 140);

export function reapSession(sid: string): number[] {
  if (sid === "" || !existsSync("/proc")) return [];
  const killed: number[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^[1-9]\d*$/u.test(name)) continue;
    try {
      const s = readFileSync(`/proc/${name}/stat`, "utf8");
      if (s.slice(s.lastIndexOf(")") + 2).split(" ")[3] === sid) {
        process.kill(Number(name), "SIGKILL");
        killed.push(Number(name));
      }
    } catch {
      continue;
    }
  }
  return killed;
}
