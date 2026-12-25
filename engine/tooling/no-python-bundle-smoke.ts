import { spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

interface XfailSpec {
  reason: string;
  exit: number;
  stdout: string;
  stderr: string;
}

interface CommandCase {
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

const repoRoot = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/u, "");
const defaultLauncher = join(repoRoot, "skills/agent-orchestration/scripts/orch");
const defaultBundle = join(repoRoot, "skills/agent-orchestration/scripts/engine.mjs");
const USAGE =
  "Usage: node engine/tooling/no-python-bundle-smoke.ts [--bundle <path>] [--launcher <path>]";
const MIN_TOOLS =
  "sh bash git dirname readlink uname stat cat grep sed awk cut tr wc mktemp mv rm mkdir rmdir chmod cp ln touch date find env id busybox sha256sum shasum sleep head tail".split(
    " ",
  );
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
const COMMANDS: readonly CommandCase[] = [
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

const TIMEOUT_MS = 20_000;
const PY_TB = "Traceback (most recent call last):";
const PY_DISP = "Cannot run Python dispatcher:";

function parseArgs(argv: readonly string[]): { bundle: string; launcher: string; help: boolean } {
  let bundle = defaultBundle;
  let launcher = defaultLauncher;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { bundle, launcher, help: true };
    if (arg !== "--bundle" && arg !== "--launcher")
      throw new Error(`Unknown arg: ${arg ?? ""}\n${USAGE}`);
    const val = argv[i + 1];
    if (val === undefined || val === "") throw new Error(`Missing value for ${arg}\n${USAGE}`);
    if (arg === "--bundle") bundle = resolve(val);
    else launcher = resolve(val);
    i += 1;
  }
  return { bundle, launcher, help: false };
}

function assertFile(path: string, label: string): void {
  accessSync(path, constants.R_OK);
  const info = statSync(path);
  if (!info.isFile() || info.size === 0) throw new Error(`${label} is missing or empty: ${path}`);
}

function buildBin(binDir: string, trapDir: string, marker: string): void {
  mkdirSync(binDir, { recursive: true });
  mkdirSync(trapDir, { recursive: true });
  symlinkSync(process.execPath, join(binDir, "node"));
  const dirs = (process.env.PATH ?? "/usr/bin:/bin").split(":").filter((d) => d !== "");
  for (const tool of MIN_TOOLS) {
    const target = dirs
      .map((d) => join(d, tool))
      .find((c) => {
        try {
          accessSync(c, constants.X_OK);
          return statSync(c).isFile();
        } catch {
          return false;
        }
      });
    if (target !== undefined) symlinkSync(target, join(binDir, tool));
  }
  const trap = `#!/bin/sh\nprintf '%s %s\\n' "$0" "$*" >>"${marker}"\nprintf 'python trap\\n' >&2\nexit 127\n`;
  for (const name of ["python3", "python"]) {
    const p = join(trapDir, name);
    writeFileSync(p, trap);
    chmodSync(p, 0o755);
  }
}

function stageSkill(scratch: string, bundle: string, launcher: string): string {
  const skillDir = join(scratch, "stage", "skills", "agent-orchestration");
  const scriptsDir = join(skillDir, "scripts");
  mkdirSync(scriptsDir, { recursive: true });
  const srcScripts = dirname(launcher);
  const staged = join(scriptsDir, "orch");
  copyFileSync(launcher, staged);
  chmodSync(staged, 0o755);
  for (const name of ["orch-launcher.sh", "engine.txt", "engine-node.txt"]) {
    const src = join(srcScripts, name);
    if (existsSync(src)) copyFileSync(src, join(scriptsDir, name));
  }
  copyFileSync(bundle, join(scriptsDir, "engine.mjs"));
  for (const name of ["catalog.yaml", "assets", "references"]) {
    const src = join(dirname(srcScripts), name);
    if (existsSync(src)) symlinkSync(src, join(skillDir, name));
  }
  return staged;
}

function snap(
  root: string,
  skip: ReadonlySet<string>,
  maxDepth: number,
  out: Map<string, string>,
  depth = 0,
): void {
  if (skip.has(root) || !existsSync(root)) return;
  let info;
  try {
    info = lstatSync(root);
  } catch {
    return;
  }
  out.set(
    root,
    `${info.isDirectory() ? "d" : info.isSymbolicLink() ? "l" : "f"}:${info.size}:${info.mtimeMs}`,
  );
  if (!info.isDirectory() || depth >= maxDepth) return;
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

function snapshotAll(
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

function diffMaps(a: Map<string, string>, b: Map<string, string>): string[] {
  const out: string[] = [];
  for (const [k, v] of b) if (a.get(k) !== v) out.push(k);
  for (const k of a.keys()) if (!b.has(k)) out.push(k);
  return out.toSorted();
}

const firstLine = (s: string): string =>
  (
    s
      .split(/\r?\n/u)
      .map((p) => p.trim())
      .find((p) => p !== "") ?? ""
  ).slice(0, 140);

function runSmoke(bundle: string, launcher: string): number {
  const major = Number(process.versions.node.split(".")[0]);
  if (!Number.isInteger(major) || major < 26)
    throw new Error(`Node 26+ required (v${process.versions.node})`);
  assertFile(bundle, "bundle");
  assertFile(launcher, "launcher");
  const realHome = process.env.HOME;
  const scratch = mkdtempSync(join(tmpdir(), "ao-no-python-"));
  const cleanup = () => rmSync(scratch, { recursive: true, force: true });
  const onSignal = () => {
    cleanup();
    process.exitCode = 130;
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    const binDir = join(scratch, "bin");
    const trapDir = join(scratch, "trap-bin");
    const marker = join(scratch, "python-called.log");
    const homeDir = join(scratch, "home");
    const tmpDir = join(scratch, "tmp");
    const workDir = join(scratch, "work");
    for (const d of [homeDir, tmpDir, workDir]) mkdirSync(d, { recursive: true });
    buildBin(binDir, trapDir, marker);
    const staged = stageSkill(scratch, bundle, launcher);
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: binDir,
      HOME: homeDir,
      TMPDIR: tmpDir,
      AO_OFFLINE: "1",
      LC_ALL: "C",
    };
    const probe = spawnSync("sh", ["-c", "command -v python3 || command -v python"], {
      cwd: workDir,
      env: baseEnv,
      encoding: "utf8",
      timeout: TIMEOUT_MS,
    });
    if (probe.status === 0) {
      console.error(`FAIL sandbox: Python must not be on PATH (found: ${probe.stdout.trim()})`);
      return 1;
    }

    const ledger = join(homeDir, "ledger.jsonl");
    const fullRoots = [repoRoot, workDir, tmpDir];
    const shallowRoots = [...new Set([tmpdir(), "/dev/shm"])];
    const skip = new Set<string>([scratch, homeDir, marker]);
    let failures = 0;
    let xfails = 0;
    let xpasses = 0;

    for (const entry of COMMANDS) {
      const before = snapshotAll(fullRoots, shallowRoots, realHome, skip);
      const args = [entry.command, ...entry.args.map((a) => a.replaceAll("{ledger}", ledger))];
      const runEnv: NodeJS.ProcessEnv = {
        ...baseEnv,
        ...entry.env,
        PATH: entry.xfail === undefined ? `${binDir}:${trapDir}` : binDir,
      };
      const run = spawnSync("sh", [staged, ...args], {
        cwd: entry.cwd ?? workDir,
        env: runEnv,
        input: entry.stdin,
        encoding: "utf8",
        timeout: TIMEOUT_MS,
      });
      const combined = `${run.stdout}${run.stderr}`;
      const fatal: string[] = [];
      if (run.error !== undefined) fatal.push(`spawn error: ${run.error.message}`);
      if (run.status === null) fatal.push("process terminated by signal or timeout");
      if (combined.includes(PY_TB)) fatal.push("printed Python traceback");
      if (combined.includes("\n    at ")) fatal.push("printed JS stack trace");
      if (existsSync(marker) && readFileSync(marker, "utf8").trim() !== "") {
        fatal.push(`attempted to run Python: ${readFileSync(marker, "utf8").trim()}`);
      }
      const leaks = diffMaps(before, snapshotAll(fullRoots, shallowRoots, realHome, skip));
      if (leaks.length > 0) fatal.push(`wrote outside HOME: ${leaks.slice(0, 5).join(", ")}`);

      const contract: string[] = [];
      if (run.status !== entry.expectedExit)
        contract.push(`exit ${run.status ?? "null"}, expected ${entry.expectedExit}`);
      if (entry.expectOutput !== "" && !combined.includes(entry.expectOutput)) {
        contract.push(`missing output: ${JSON.stringify(entry.expectOutput)}`);
      }
      if (combined.includes(PY_DISP)) contract.push("fell back to missing Python dispatcher");
      for (const rel of entry.expectHomeFiles ?? []) {
        if (!existsSync(join(homeDir, rel))) contract.push(`missing HOME file: ${rel}`);
      }

      if (fatal.length > 0) {
        failures += 1;
        console.error(`FAIL ${entry.command}: ${fatal.join("; ")} | ${firstLine(combined)}`);
      } else if (entry.xfail === undefined) {
        if (contract.length > 0) {
          failures += 1;
          console.error(`FAIL ${entry.command}: ${contract.join("; ")} | ${firstLine(combined)}`);
        } else console.log(`PASS ${entry.command}: exit ${run.status}`);
      } else if (contract.length === 0) {
        xpasses += 1;
        console.log(`xpass: remove the xfail for ${entry.command} (${entry.xfail.reason})`);
      } else if (
        run.status === entry.xfail.exit &&
        run.stdout === entry.xfail.stdout &&
        run.stderr === entry.xfail.stderr
      ) {
        xfails += 1;
        console.log(`XFAIL ${entry.command}: ${entry.xfail.reason}`);
      } else {
        failures += 1;
        console.error(`FAIL ${entry.command}: xfail signature mismatch | ${firstLine(combined)}`);
      }
    }

    const passed = COMMANDS.length - failures - xfails - xpasses;
    console.log(
      `no-python bundle smoke (node v${process.versions.node}): ${passed} pass, ${xfails} xfail, ${xpasses} xpass, ${failures} fail`,
    );
    return failures === 0 ? 0 : 1;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    cleanup();
  }
}

if (import.meta.main) {
  try {
    const { bundle, launcher, help } = parseArgs(process.argv.slice(2));
    if (help) console.log(USAGE);
    else process.exitCode = runSmoke(bundle, launcher);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
