import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

export interface CommandCase {
  command: string;
  args: readonly string[];
  expectedExit: number;
  expectOutput: string;
  env?: Readonly<Record<string, string>>;
  expectHomeFiles?: readonly string[];
  xfail?: ReturnType<typeof xf>;
}

const DISPATCH_LINE = "Cannot run Python dispatcher: spawn python3 ENOENT";
const ACTION_PREFIX = "action: Python is unavailable for this command. Install python3, or follow ";
const DISPATCH = { exit: 1, stdout: "", stderr: `${DISPATCH_LINE}\n` };
export const KNOWN_ENGINE_VERSIONS = new Set(["0.144.7", "0.145.0", "0.146.0"]);

export function isDispatchEnoent(stderr: string, skillDir: string): boolean {
  const oneLine = `${DISPATCH_LINE}\n`;
  const twoLine = `${DISPATCH_LINE}\n${ACTION_PREFIX}${join(skillDir, "references/no-python.md")}\n`;
  return stderr === oneLine || stderr === twoLine;
}

const xf = (reason: string, hybridStage: number | null, hybridDefer: string) => ({
  reason,
  ...DISPATCH,
  hybridStage,
  hybridDefer,
});
const ASSETS_XF = xf("missing assets.yaml (#618 comment 8067915324, lane 5)", 1, "other");
const ITEM_GIT_XF = xf(
  "engine calls git rev-parse --show-toplevel before item --help; defers when git is absent (#842, node:26.15.0-slim)",
  null,
  "other",
);
const DISPATCH_XF = xf(
  "Python fallback requires an interpreter when the output encoding bypasses the engine (#842)",
  null,
  "non-UTF-8 Python output",
);
const TOP_ONLY = new Set(["node_modules", ".git"]);
const LOG_ARGS =
  "--event friction --ref smoke-1 --category tool-economy --severity P3 --note clean --unlinked --ledger {ledger}".split(
    " ",
  );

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
  {
    command: "item",
    args: ["--help"],
    expectedExit: 0,
    expectOutput: "usage: orch.py item",
    xfail: ITEM_GIT_XF,
  },
  {
    command: "dispatch-check",
    args: ["--ref", "smoke-1"],
    expectedExit: 1,
    expectOutput: "action:",
    // Both ts and hybrid defer before command dispatch with this Python output mode.
    env: { AO_ENGINE: "ts", PYTHONUTF8: "0" },
    xfail: DISPATCH_XF,
  },
  {
    command: "select",
    args: [],
    expectedExit: 2,
    expectOutput: "orch.py select: error: the following arguments are required:",
    env: { AO_ENGINE: "ts", AO_NATIVE: "0" },
  },
];

export function selfCheck(
  root: string,
  pathEnv: string,
  shBin = "/bin/sh",
  timeoutMs = 20_000,
): string[] {
  const hits = new Set<string>();
  const f = spawnSync("find", [root, "-xdev", "-name", "python*", "-type", "f", "-perm", "/111"], {
    encoding: "utf8",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  if (f.error) return [`find failed: ${f.error.message}`];
  if (f.status !== 0)
    return [`find exited ${String(f.status)}: ${firstLine(f.stderr) || "signal or timeout"}`];
  const c = spawnSync(
    shBin,
    [
      "-c",
      'for p in python python3; do out=$(command -v "$p"); rc=$?; if [ "$rc" -eq 0 ]; then printf "%s\\n" "$out"; elif [ "$rc" -ne 1 ] && [ "$rc" -ne 127 ]; then exit "$rc"; fi; done',
    ],
    {
      env: { PATH: pathEnv },
      encoding: "utf8",
      timeout: Math.min(5_000, timeoutMs),
      killSignal: "SIGKILL",
    },
  );
  if (c.error) return [`command -v failed: ${c.error.message}`];
  if (c.status !== 0)
    return [`command -v exited ${String(c.status)}: ${firstLine(c.stderr) || "signal or timeout"}`];
  for (const line of `${f.stdout}\n${c.stdout}`.split(/\r?\n/u))
    if (line.trim() !== "") hits.add(line.trim());
  return [...hits].toSorted();
}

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
