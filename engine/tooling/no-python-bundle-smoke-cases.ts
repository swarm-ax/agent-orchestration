import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

interface XfailSpec {
  reason: string;
  exit: number;
  stdout: string;
  stderr: string;
}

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
  xfail?: XfailSpec;
}

const DISPATCH_XFAIL = {
  exit: 1,
  stdout: "",
  stderr: "Cannot run Python dispatcher: spawn python3 ENOENT\n",
};

const AO_HOME_SUBDIRS = [
  ".config/agent-orchestration",
  ".cache/agent-orchestration",
  ".local/share/agent-orchestration",
  ".local/state/agent-orchestration",
  "Library/Caches/agent-orchestration",
];

// Single table so extending the pre-5b list is a one-line change.
export const COMMANDS: readonly CommandCase[] = [
  {
    command: "log",
    args: [
      "--event",
      "friction",
      "--ref",
      "smoke-1",
      "--category",
      "tool-economy",
      "--severity",
      "P3",
      "--note",
      "clean-host smoke",
      "--unlinked",
      "--ledger",
      "{ledger}",
    ],
    expectedExit: 0,
    expectOutput: "",
    note: "released: first run creating the ledger",
    expectHomeFiles: ["ledger.jsonl"],
    xfail: { reason: "missing assets.yaml (#618 comment 8067915324, lane 5)", ...DISPATCH_XFAIL },
  },
  {
    command: "check",
    args: [],
    expectedExit: 0,
    expectOutput: "",
    note: "released: clean-host check",
    xfail: { reason: "missing assets.yaml (#618 comment 8067915324, lane 5)", ...DISPATCH_XFAIL },
  },
  {
    command: "item",
    args: ["--help"],
    expectedExit: 0,
    expectOutput: "usage: orch.py item",
    note: "released: read/usage form",
  },
  {
    command: "dispatch-check",
    args: ["--ref", "smoke-1"],
    expectedExit: 1,
    expectOutput: "action:",
    note: "released: refusal form fails closed without Python",
    xfail: {
      reason: "not in the released bundle until the pin to 0.145.0 (#1976)",
      ...DISPATCH_XFAIL,
    },
  },
  {
    command: "select",
    args: [],
    expectedExit: 2,
    expectOutput: "orch.py select: error: the following arguments are required:",
    note: "bundle check: executes select in engine.mjs without Python",
    env: { AO_ENGINE: "ts", AO_NATIVE: "0" },
  },
  // pending: gap owner lane N (#618 comment 8067915324) — probe --init, tick, review-round --help, land-check --help
];

function entrySignature(root: string): string | undefined {
  let info;
  try {
    info = lstatSync(root);
  } catch {
    return undefined;
  }
  const kind = info.isDirectory() ? "d" : info.isSymbolicLink() ? "l" : "f";
  return `${kind}:${info.size}:${info.mtimeMs}`;
}

function snap(
  root: string,
  skip: ReadonlySet<string>,
  maxDepth: number,
  out: Map<string, string>,
  depth = 0,
): void {
  if (skip.has(root) || !existsSync(root)) return;
  const sig = entrySignature(root);
  if (sig === undefined) return;
  out.set(root, sig);
  if (!sig.startsWith("d:") || depth >= maxDepth) return;
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name === "node_modules" || e.name === ".git") continue;
    snap(join(root, e.name), skip, maxDepth, out, depth + 1);
  }
}

export function snapshotAll(
  fullRoots: readonly string[],
  shallowRoots: readonly string[],
  realHome: string | undefined,
  skip: ReadonlySet<string>,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of fullRoots) snap(r, skip, 6, out);
  for (const r of shallowRoots) snap(r, skip, 1, out);
  if (realHome !== undefined && realHome !== "") {
    snap(realHome, skip, 1, out);
    for (const sub of AO_HOME_SUBDIRS) snap(join(realHome, sub), skip, 6, out);
  }
  return out;
}

export function diffMaps(a: Map<string, string>, b: Map<string, string>): string[] {
  const out: string[] = [];
  for (const [k, v] of b) if (a.get(k) !== v) out.push(k);
  for (const k of a.keys()) if (!b.has(k)) out.push(k);
  return out.toSorted();
}

export const firstLine = (s: string): string =>
  (
    s
      .split(/\r?\n/u)
      .map((p) => p.trim())
      .find((p) => p !== "") ?? ""
  ).slice(0, 140);
