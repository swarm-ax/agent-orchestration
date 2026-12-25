import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

export interface CommandCase {
  command: string;
  args: readonly string[];
  expectedExit: number;
  expectOutput: string;
  note: string;
  env?: Readonly<Record<string, string>>;
  stdin?: string;
  cwd?: string;
  expectHomeFiles?: readonly string[];
  xfail?: {
    reason: string;
    exit: number;
    stdout: string;
    stderr: string;
    hybridStage: number | null;
    hybridDefer: string;
  };
}

const DISPATCH = {
  exit: 1,
  stdout: "",
  stderr: "Cannot run Python dispatcher: spawn python3 ENOENT\n",
};
const MAX_ENTRIES = 100_000;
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
    note: "first run creating ledger",
    expectHomeFiles: ["ledger.jsonl"],
    xfail: {
      reason: "missing assets.yaml (#618 comment 8067915324, lane 5)",
      ...DISPATCH,
      hybridStage: 1,
      hybridDefer: "other",
    },
  },
  {
    command: "check",
    args: [],
    expectedExit: 0,
    expectOutput: "",
    note: "clean-host check",
    xfail: {
      reason: "missing assets.yaml (#618 comment 8067915324, lane 5)",
      ...DISPATCH,
      hybridStage: 1,
      hybridDefer: "other",
    },
  },
  {
    command: "item",
    args: ["--help"],
    expectedExit: 0,
    expectOutput: "usage: orch.py item",
    note: "read/usage form",
  },
  {
    command: "dispatch-check",
    args: ["--ref", "smoke-1"],
    expectedExit: 1,
    expectOutput: "action:",
    note: "refusal form fails closed",
    xfail: {
      reason: "not in released bundle until 0.145.0 (#1976)",
      ...DISPATCH,
      hybridStage: null,
      hybridDefer: "stage not approved",
    },
  },
  {
    command: "select",
    args: [],
    expectedExit: 2,
    expectOutput: "orch.py select: error: the following arguments are required:",
    note: "executes bundle without Python",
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
  if (out.size >= MAX_ENTRIES) throw new Error(`snapshot cap exceeded (${MAX_ENTRIES}) at ${root}`);
  try {
    const info = lstatSync(root);
    const kind = info.isDirectory() ? "d" : info.isSymbolicLink() ? "l" : "f";
    out.set(root, `${kind}:${info.mode}:${info.size}:${info.mtimeMs}`);
    if (kind !== "d" || depth >= maxDepth) return;
    for (const e of readdirSync(root, { withFileTypes: true })) {
      snap(join(root, e.name), skip, TOP_ONLY.has(e.name) ? depth + 1 : maxDepth, out, depth + 1);
    }
  } catch {
    return;
  }
}

export function snapshotAll(
  roots: readonly string[],
  realHome: string | undefined,
  skip: ReadonlySet<string>,
): { map: Map<string, string>; error?: string } {
  const map = new Map<string, string>();
  try {
    for (const r of roots) snap(r, skip, 6, map);
    if (realHome !== undefined && realHome !== "") snap(realHome, skip, 6, map);
    return { map };
  } catch (error) {
    return { map, error: error instanceof Error ? error.message : String(error) };
  }
}

export function diffMaps(a: Map<string, string>, b: Map<string, string>): string[] {
  const out = [...b].filter(([k, v]) => a.get(k) !== v).map(([k]) => k);
  for (const k of a.keys()) if (!b.has(k)) out.push(k);
  return out.toSorted();
}

export const firstLine = (s: string): string =>
  (
    s
      .split(/\r?\n/u)
      .map((p) => p.trim())
      .find(Boolean) ?? ""
  ).slice(0, 140);
