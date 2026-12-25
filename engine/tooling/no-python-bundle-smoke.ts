import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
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

import {
  COMMANDS,
  diffMaps,
  firstLine,
  snapshotAll,
  type CommandCase,
} from "./no-python-bundle-smoke-cases.ts";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/u, "");
const defaultLauncher = join(repoRoot, "skills/agent-orchestration/scripts/orch");
const defaultBundle = join(repoRoot, "skills/agent-orchestration/scripts/engine.mjs");
const USAGE =
  "Usage: node engine/tooling/no-python-bundle-smoke.ts [--bundle <path>] [--launcher <path>]";
const MIN_TOOLS =
  "sh bash git dirname readlink uname stat cat grep sed awk cut tr wc mktemp mv rm mkdir rmdir chmod cp ln touch date find env id busybox sha256sum shasum sleep head tail".split(
    " ",
  );
const TIMEOUT_MS = 20_000;
const PY_TB = "Traceback (most recent call last):";
const PY_DISP = "Cannot run Python dispatcher:";

type Verdict = "pass" | "xfail" | "xpass" | "fail";

interface Sandbox {
  scratch: string;
  binDir: string;
  trapDir: string;
  marker: string;
  homeDir: string;
  tmpDir: string;
  workDir: string;
  staged: string;
  baseEnv: NodeJS.ProcessEnv;
  fullRoots: readonly string[];
  shallowRoots: readonly string[];
  realHome: string | undefined;
  skip: ReadonlySet<string>;
}

function parseArgs(argv: readonly string[]): { bundle: string; launcher: string; help: boolean } {
  let bundle = defaultBundle;
  let launcher = defaultLauncher;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { bundle, launcher, help: true };
    if (arg !== "--bundle" && arg !== "--launcher") {
      throw new Error(`Unknown arg: ${arg ?? ""}\n${USAGE}`);
    }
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

function setupSandbox(scratch: string, bundle: string, launcher: string): Sandbox {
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
  return {
    scratch,
    binDir,
    trapDir,
    marker,
    homeDir,
    tmpDir,
    workDir,
    staged,
    baseEnv,
    fullRoots: [repoRoot, workDir, tmpDir],
    shallowRoots: [...new Set([tmpdir(), "/dev/shm"])],
    realHome: process.env.HOME,
    skip: new Set<string>([scratch, homeDir, marker]),
  };
}

function fatalReasons(
  run: SpawnSyncReturns<string>,
  combined: string,
  marker: string,
  leaks: readonly string[],
): string[] {
  const fatal: string[] = [];
  if (run.error !== undefined) fatal.push(`spawn error: ${run.error.message}`);
  if (run.status === null) fatal.push("process terminated by signal or timeout");
  if (combined.includes(PY_TB)) fatal.push("printed Python traceback");
  if (combined.includes("\n    at ")) fatal.push("printed JS stack trace");
  const trapLog = existsSync(marker) ? readFileSync(marker, "utf8").trim() : "";
  if (trapLog !== "") fatal.push(`attempted to run Python: ${trapLog}`);
  if (leaks.length > 0) fatal.push(`wrote outside HOME: ${leaks.slice(0, 5).join(", ")}`);
  return fatal;
}

function contractReasons(
  entry: CommandCase,
  run: SpawnSyncReturns<string>,
  combined: string,
  homeDir: string,
): string[] {
  const reasons: string[] = [];
  if (run.status !== entry.expectedExit) {
    reasons.push(`exit ${run.status ?? "null"}, expected ${entry.expectedExit}`);
  }
  if (entry.expectOutput !== "" && !combined.includes(entry.expectOutput)) {
    reasons.push(`missing output: ${JSON.stringify(entry.expectOutput)}`);
  }
  if (combined.includes(PY_DISP)) reasons.push("fell back to missing Python dispatcher");
  for (const rel of entry.expectHomeFiles ?? []) {
    if (!existsSync(join(homeDir, rel))) reasons.push(`missing HOME file: ${rel}`);
  }
  return reasons;
}

function reportRow(
  entry: CommandCase,
  run: SpawnSyncReturns<string>,
  combined: string,
  fatal: readonly string[],
  contract: readonly string[],
): Verdict {
  if (fatal.length > 0) {
    console.error(`FAIL ${entry.command}: ${fatal.join("; ")} | ${firstLine(combined)}`);
    return "fail";
  }
  const xf = entry.xfail;
  if (xf === undefined) {
    if (contract.length === 0) {
      console.log(`PASS ${entry.command}: exit ${run.status}`);
      return "pass";
    }
    console.error(`FAIL ${entry.command}: ${contract.join("; ")} | ${firstLine(combined)}`);
    return "fail";
  }
  if (contract.length === 0) {
    console.log(`xpass: remove the xfail for ${entry.command} (${xf.reason})`);
    return "xpass";
  }
  if (run.status === xf.exit && run.stdout === xf.stdout && run.stderr === xf.stderr) {
    console.log(`XFAIL ${entry.command}: ${xf.reason}`);
    return "xfail";
  }
  console.error(`FAIL ${entry.command}: xfail signature mismatch | ${firstLine(combined)}`);
  return "fail";
}

function runRow(sb: Sandbox, entry: CommandCase, ledger: string): Verdict {
  const before = snapshotAll(sb.fullRoots, sb.shallowRoots, sb.realHome, sb.skip);
  const args = [entry.command, ...entry.args.map((a) => a.replaceAll("{ledger}", ledger))];
  const runEnv: NodeJS.ProcessEnv = {
    ...sb.baseEnv,
    ...entry.env,
    PATH: entry.xfail === undefined ? `${sb.binDir}:${sb.trapDir}` : sb.binDir,
  };
  const run = spawnSync("sh", [sb.staged, ...args], {
    cwd: entry.cwd ?? sb.workDir,
    env: runEnv,
    input: entry.stdin,
    encoding: "utf8",
    timeout: TIMEOUT_MS,
  });
  const combined = `${run.stdout}${run.stderr}`;
  const leaks = diffMaps(before, snapshotAll(sb.fullRoots, sb.shallowRoots, sb.realHome, sb.skip));
  const fatal = fatalReasons(run, combined, sb.marker, leaks);
  const contract = contractReasons(entry, run, combined, sb.homeDir);
  return reportRow(entry, run, combined, fatal, contract);
}

function runSmoke(bundle: string, launcher: string): number {
  const major = Number(process.versions.node.split(".")[0]);
  if (!Number.isInteger(major) || major < 26) {
    throw new Error(`Node 26+ required (v${process.versions.node})`);
  }
  assertFile(bundle, "bundle");
  assertFile(launcher, "launcher");
  const scratch = mkdtempSync(join(tmpdir(), "ao-no-python-"));
  const cleanup = () => rmSync(scratch, { recursive: true, force: true });
  const onSignal = () => {
    cleanup();
    process.exitCode = 130;
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    const sb = setupSandbox(scratch, bundle, launcher);
    const probe = spawnSync("sh", ["-c", "command -v python3 || command -v python"], {
      cwd: sb.workDir,
      env: sb.baseEnv,
      encoding: "utf8",
      timeout: TIMEOUT_MS,
    });
    if (probe.status === 0) {
      console.error(`FAIL sandbox: Python must not be on PATH (found: ${probe.stdout.trim()})`);
      return 1;
    }
    const ledger = join(sb.homeDir, "ledger.jsonl");
    const counts: Record<Verdict, number> = { pass: 0, xfail: 0, xpass: 0, fail: 0 };
    for (const entry of COMMANDS) counts[runRow(sb, entry, ledger)] += 1;
    console.log(
      `no-python bundle smoke (node v${process.versions.node}): ${counts.pass} pass, ${counts.xfail} xfail, ${counts.xpass} xpass, ${counts.fail} fail`,
    );
    return counts.fail === 0 ? 0 : 1;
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
