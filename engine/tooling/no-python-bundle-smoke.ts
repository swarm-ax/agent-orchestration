import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

interface CommandCase {
  command: string;
  args: readonly string[];
  expectedExit: number;
  expectOutput: string;
  note: string;
}

const repoRoot = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/u, "");
const defaultLauncher = join(repoRoot, "skills/agent-orchestration/scripts/orch");
const defaultBundle = join(repoRoot, "skills/agent-orchestration/scripts/engine.mjs");
const USAGE =
  "Usage: node engine/tooling/no-python-bundle-smoke.ts [--bundle <path>] [--launcher <path>]";

const MIN_TOOLS = [
  "sh",
  "bash",
  "git",
  "dirname",
  "readlink",
  "uname",
  "stat",
  "cat",
  "grep",
  "sed",
  "awk",
  "cut",
  "tr",
  "wc",
  "mktemp",
  "mv",
  "rm",
  "mkdir",
  "rmdir",
  "chmod",
  "cp",
  "ln",
  "touch",
  "date",
  "find",
  "env",
  "id",
  "busybox",
  "sha256sum",
  "shasum",
  "sleep",
  "head",
  "tail",
] as const;

// Keep every command check in one table so extending the pre-5b list is a one-line change.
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
  },
  {
    command: "check",
    args: [],
    expectedExit: 0,
    expectOutput: "",
    note: "released: clean-host check",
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
  },
  {
    command: "select",
    args: [],
    expectedExit: 1,
    expectOutput: "action:",
    note: "non-released: hands off with actionable no-Python message",
  },
  // pending: gap owner lane N (#618 comment 8067915324)
  // { command: "probe", args: ["--init"], expectedExit: 0, expectOutput: "", note: "pre-5b smoke" },
  // pending: gap owner lane N (#618 comment 8067915324)
  // { command: "select", args: ["--available", "provider:model@medium"], expectedExit: 0, expectOutput: "", note: "pre-5b smoke" },
  // pending: gap owner lane N (#618 comment 8067915324)
  // { command: "tick", args: [], expectedExit: 0, expectOutput: "", note: "pre-5b smoke" },
  // pending: gap owner lane N (#618 comment 8067915324)
  // { command: "review-round", args: ["--help"], expectedExit: 0, expectOutput: "", note: "pre-5b smoke" },
  // pending: gap owner lane N (#618 comment 8067915324)
  // { command: "land-check", args: ["--help"], expectedExit: 0, expectOutput: "", note: "pre-5b smoke" },
];

const COMMAND_TIMEOUT_MS = 20_000;
const PYTHON_TRACEBACK = "Traceback (most recent call last):";
const PYTHON_DISPATCHER = "Cannot run Python dispatcher:";

function parseArgs(argv: readonly string[]): { bundle: string; launcher: string; help: boolean } {
  let bundle = defaultBundle;
  let launcher = defaultLauncher;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      return { bundle, launcher, help: true };
    }
    if (arg === "--bundle" || arg === "--launcher") {
      const value = argv[i + 1];
      if (value === undefined || value === "") {
        throw new Error(`Missing value for ${arg}\n${USAGE}`);
      }
      if (arg === "--bundle") bundle = resolve(value);
      else launcher = resolve(value);
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg ?? ""}\n${USAGE}`);
    }
  }
  return { bundle, launcher, help: false };
}

function assertNode26(): void {
  const major = Number(process.versions.node.split(".")[0]);
  if (!Number.isInteger(major) || major < 26) {
    throw new Error(`Node 26+ is required (found: v${process.versions.node})`);
  }
}

function assertFileNonEmpty(path: string, label: string): void {
  accessSync(path, constants.R_OK);
  const info = statSync(path);
  if (!info.isFile() || info.size === 0) {
    throw new Error(`${label} is missing or empty: ${path}`);
  }
}

function findExecutable(name: string, pathEnv: string): string | undefined {
  for (const dir of pathEnv.split(":")) {
    if (dir === "") continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}

function buildSandboxBin(binDir: string): void {
  mkdirSync(binDir, { recursive: true });
  symlinkSync(process.execPath, join(binDir, "node"));
  const hostPath = process.env.PATH ?? "/usr/bin:/bin";
  for (const tool of MIN_TOOLS) {
    const target = findExecutable(tool, hostPath);
    if (target !== undefined) {
      symlinkSync(target, join(binDir, tool));
    }
  }
}

function listFilesRecursive(root: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) found.push(...listFilesRecursive(full));
    else found.push(full);
  }
  return found.toSorted();
}

function checkResult(
  entry: CommandCase,
  exit: number | null,
  output: string,
  err?: Error,
): string[] {
  const reasons: string[] = [];
  if (err !== undefined) reasons.push(`spawn error: ${err.message}`);
  if (exit === null) reasons.push("process terminated by signal or timeout");
  else if (exit !== entry.expectedExit) {
    reasons.push(`exit ${exit}, expected ${entry.expectedExit}`);
  }
  if (entry.expectOutput !== "" && !output.includes(entry.expectOutput)) {
    reasons.push(`missing expected output: ${JSON.stringify(entry.expectOutput)}`);
  }
  if (output.includes(PYTHON_TRACEBACK)) reasons.push("printed Python traceback");
  if (output.includes(PYTHON_DISPATCHER)) reasons.push("fell back to missing Python dispatcher");
  if (output.includes("\n    at ")) reasons.push("printed JS stack trace");
  return reasons;
}

function summarizeOutput(output: string): string {
  const line = output
    .split(/\r?\n/u)
    .map((part) => part.trim())
    .find((part) => part !== "");
  return line === undefined ? "" : line.slice(0, 140);
}

function runSmoke(bundle: string, launcher: string): number {
  assertNode26();
  assertFileNonEmpty(bundle, "bundle");
  assertFileNonEmpty(launcher, "launcher");

  const scratch = mkdtempSync(join(tmpdir(), "ao-no-python-"));
  try {
    const binDir = join(scratch, "bin");
    const homeDir = join(scratch, "home");
    const xdgConfig = join(scratch, "xdg", "config");
    const xdgData = join(scratch, "xdg", "data");
    const xdgCache = join(scratch, "xdg", "cache");
    const xdgState = join(scratch, "xdg", "state");
    const tmpDir = join(scratch, "tmp");
    const workDir = join(scratch, "work");
    for (const dir of [homeDir, xdgConfig, xdgData, xdgCache, xdgState, tmpDir, workDir]) {
      mkdirSync(dir, { recursive: true });
    }
    buildSandboxBin(binDir);

    const env: NodeJS.ProcessEnv = {
      PATH: binDir,
      HOME: homeDir,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_DATA_HOME: xdgData,
      XDG_CACHE_HOME: xdgCache,
      XDG_STATE_HOME: xdgState,
      TMPDIR: tmpDir,
      AO_OFFLINE: "1",
      LC_ALL: "C",
    };

    const pythonProbe = spawnSync("sh", ["-c", "command -v python3 || command -v python"], {
      cwd: workDir,
      env,
      encoding: "utf8",
      timeout: COMMAND_TIMEOUT_MS,
    });
    if (pythonProbe.status === 0) {
      const found = `${pythonProbe.stdout}${pythonProbe.stderr}`.trim();
      console.error(`FAIL sandbox: Python must not be on PATH (found: ${found})`);
      return 1;
    }

    const ledger = join(homeDir, "ledger.jsonl");
    const outsideDirs = [workDir, xdgConfig, xdgData, xdgCache, xdgState, tmpDir];
    let failures = 0;

    for (const entry of COMMANDS) {
      const args = [entry.command, ...entry.args.map((arg) => arg.replaceAll("{ledger}", ledger))];
      const run = spawnSync("sh", [launcher, ...args], {
        cwd: workDir,
        env,
        encoding: "utf8",
        timeout: COMMAND_TIMEOUT_MS,
      });
      const combined = `${run.stdout}${run.stderr}`;
      const reasons = checkResult(entry, run.status, combined, run.error);
      const leaked = outsideDirs.flatMap((dir) => listFilesRecursive(dir));
      if (leaked.length > 0) {
        reasons.push(`wrote outside HOME: ${leaked.join(", ")}`);
      }
      if (reasons.length > 0) {
        failures += 1;
        const sample = summarizeOutput(combined);
        console.error(
          `FAIL ${entry.command} (${entry.note}): ${reasons.join("; ")}${sample === "" ? "" : ` | ${sample}`}`,
        );
      } else {
        console.log(`PASS ${entry.command} (${entry.note}): exit ${run.status ?? "null"}`);
      }
    }

    const passed = COMMANDS.length - failures;
    console.log(
      `no-python bundle smoke (node v${process.versions.node}): ${passed}/${COMMANDS.length} passed`,
    );
    return failures === 0 ? 0 : 1;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    const { bundle, launcher, help } = parseArgs(process.argv.slice(2));
    if (help) {
      console.log(USAGE);
    } else {
      process.exitCode = runSmoke(bundle, launcher);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
