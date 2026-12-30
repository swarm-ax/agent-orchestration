// Runs a Node fallback bundle (build-node-bundle.ts) where no Python interpreter exists (#842 N5).
// Self-check verifies interpreter absence first; snapshots verify no writes outside sandbox HOME.
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  COMMANDS,
  KNOWN_ENGINE_VERSIONS,
  diffMaps,
  firstLine,
  isDispatchEnoent,
  selfCheck,
  snapshotAll,
  type CommandCase,
} from "./no-python-bundle-smoke-cases.ts";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/u, "");
const USAGE = "Usage: node engine/tooling/no-python-bundle-smoke.ts --bundle P [--launcher P]";
const MIN_TOOLS =
  "sh bash dirname readlink uname stat cat grep sed awk cut tr wc mktemp mv rm mkdir rmdir chmod cp ln touch date find env id busybox sha256sum shasum sleep head tail";
const DEFAULT_TIMEOUT_MS = 20_000;
type Verdict = "pass" | "xfail" | "xpass" | "fail";
type Sb = ReturnType<typeof setupSandbox>;

const VALID_TIMEOUT_TARGETS = new Set([
  "self-check",
  ...COMMANDS.flatMap((entry) => [
    `row:${entry.command}`,
    ...(entry.xfail === undefined ? [] : [`hybrid:${entry.command}`]),
  ]),
]);
type TimeoutConfig = { ms: number; target: string | undefined };

function resolveTimeouts(
  rawMs = process.env.AO_SMOKE_TIMEOUT_MS,
  rawTarget = process.env.AO_SMOKE_TIMEOUT_TARGET,
): TimeoutConfig {
  let ms = DEFAULT_TIMEOUT_MS;
  if (rawMs !== undefined) {
    const parsed = /^[1-9]\d*$/u.test(rawMs) ? Number(rawMs) : Number.NaN;
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      throw new Error(
        `Invalid AO_SMOKE_TIMEOUT_MS: expected positive integer, got ${JSON.stringify(rawMs)}`,
      );
    }
    ms = parsed;
  }
  if (rawTarget !== undefined && !VALID_TIMEOUT_TARGETS.has(rawTarget)) {
    throw new Error(`Invalid AO_SMOKE_TIMEOUT_TARGET: ${JSON.stringify(rawTarget)}`);
  }
  return { ms, target: rawTarget };
}

function timeoutFor(timeouts: TimeoutConfig, scope: string): number {
  return timeouts.target === undefined || timeouts.target === scope
    ? timeouts.ms
    : DEFAULT_TIMEOUT_MS;
}

function parseArgs(argv: readonly string[]): { bundle: string; launcher: string; help: boolean } {
  const res = {
    bundle: "",
    launcher: join(repoRoot, "skills/agent-orchestration/scripts/orch"),
    help: argv.includes("--help") || argv.includes("-h"),
  };
  for (let i = 0; !res.help && i < argv.length; i += 2) {
    const [a, v] = [argv[i], argv[i + 1]];
    if ((a !== "--bundle" && a !== "--launcher") || v === undefined || v === "")
      throw new Error(`Invalid arg\n${USAGE}`);
    res[a === "--bundle" ? "bundle" : "launcher"] = resolve(v);
  }
  if (!res.help && res.bundle === "") throw new Error(`--bundle is required\n${USAGE}`);
  return res;
}

function setupSandbox(scratch: string, bundle: string, launcher: string) {
  const binDir = join(scratch, "bin"),
    stageDir = join(scratch, "stage"),
    homeDir = join(scratch, "home"),
    tmpDir = join(scratch, "tmp"),
    workDir = join(scratch, "work");
  for (const d of [binDir, homeDir, tmpDir, workDir]) fs.mkdirSync(d, { recursive: true });
  fs.symlinkSync(process.execPath, join(binDir, "node"));
  const pathDirs = (process.env.PATH ?? "/usr/bin:/bin").split(":").filter(Boolean);
  for (const tool of MIN_TOOLS.split(" ")) {
    const hit = pathDirs
      .map((d) => join(d, tool))
      .find((c) => fs.existsSync(c) && fs.statSync(c).isFile());
    if (hit !== undefined) fs.symlinkSync(hit, join(binDir, tool));
  }
  const skillDir = join(stageDir, "skills/agent-orchestration"),
    scriptsDir = join(skillDir, "scripts");
  fs.mkdirSync(scriptsDir, { recursive: true });
  const srcScripts = dirname(launcher),
    staged = join(scriptsDir, "orch");
  fs.copyFileSync(launcher, staged);
  fs.chmodSync(staged, 0o755);
  for (const f of ["orch-launcher.sh", "engine.txt", "engine-node.txt"])
    if (fs.existsSync(join(srcScripts, f)))
      fs.copyFileSync(join(srcScripts, f), join(scriptsDir, f));
  fs.copyFileSync(bundle, join(scriptsDir, "engine.mjs"));
  for (const f of ["catalog.yaml", "assets", "references"])
    if (fs.existsSync(join(dirname(srcScripts), f)))
      fs.symlinkSync(join(dirname(srcScripts), f), join(skillDir, f));
  const skip = new Set([homeDir]);
  if (
    process.env.GITHUB_ACTIONS === "true" &&
    process.env.HOME !== undefined &&
    process.env.HOME !== ""
  )
    skip.add(join(process.env.HOME, "actions-runner/extracted/_diag"));
  const shared = process.env.AO_SMOKE_SHARED_ROOTS?.split(":").filter(Boolean);
  const sharedRoots =
    shared !== undefined && shared.length > 0 ? shared : [tmpdir(), "/dev/shm", "/var/tmp"];
  return {
    homeDir,
    workDir,
    skillDir,
    staged,
    realHome: process.env.HOME,
    skip,
    roots: [repoRoot, workDir, tmpDir, stageDir, ...sharedRoots],
    baseEnv: { HOME: homeDir, PATH: binDir, TMPDIR: tmpDir, AO_OFFLINE: "1" },
  };
}

function checkContract(
  entry: CommandCase,
  run: SpawnSyncReturns<string>,
  combined: string,
  homeDir: string,
): string[] {
  const issues: string[] = [];
  if (combined.includes("Cannot run Python dispatcher:"))
    issues.push("deferred to unavailable Python dispatcher");
  if (run.status !== entry.expectedExit)
    issues.push(`exit ${String(run.status)} (expected ${entry.expectedExit})`);
  if (entry.expectOutput !== "" && !combined.includes(entry.expectOutput))
    issues.push(`output missing ${JSON.stringify(entry.expectOutput)}`);
  for (const rel of entry.expectHomeFiles ?? [])
    if (!fs.existsSync(join(homeDir, rel))) issues.push(`missing HOME file ${rel}`);
  return issues;
}

function verifyHybrid(
  sb: Sb,
  entry: CommandCase,
  args: readonly string[],
  timeoutMs: number,
): string | undefined {
  const xf = entry.xfail;
  if (xf === undefined) return undefined;
  const probeDir = fs.mkdtempSync(join(sb.homeDir, ".probe-")),
    probeHome = join(probeDir, "home");
  fs.mkdirSync(probeHome);
  try {
    const r = spawnSync("sh", [sb.staged, ...args], {
      cwd: sb.workDir,
      env: {
        ...sb.baseEnv,
        ...entry.env,
        HOME: probeHome,
        AO_ENGINE: "hybrid",
        AO_PYTHON_CLI: join(sb.workDir, "missing.py"),
      },
      encoding: "utf8",
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    });
    if (r.error) return `hybrid spawn error: ${r.error.message}`;
    if (r.status === null) return "hybrid process terminated by signal or timeout";
    const outside = fs.readdirSync(probeDir).filter((n) => n !== "home");
    if (outside.length > 0) return `hybrid probe wrote outside HOME: ${outside.join(", ")}`;
    return r.status !== xf.exit ||
      r.stdout !== xf.stdout ||
      !isDispatchEnoent(r.stderr, sb.skillDir)
      ? `hybrid mismatch: exit=${String(r.status)}`
      : undefined;
  } finally {
    fs.rmSync(probeDir, { recursive: true, force: true });
  }
}

function report(
  entry: CommandCase,
  run: SpawnSyncReturns<string>,
  fatal: readonly string[],
  contract: readonly string[],
  mismatch: string | undefined,
): Verdict {
  const xf = entry.xfail;
  const err =
    fatal.length > 0
      ? fatal.join("; ")
      : contract.length === 0
        ? ""
        : xf === undefined
          ? contract.join("; ")
          : (mismatch ?? "");
  if (err !== "") {
    console.error(`FAIL ${entry.command}: ${err} | ${firstLine(`${run.stdout}${run.stderr}`)}`);
    return "fail";
  }
  if (contract.length === 0) {
    console.log(
      xf === undefined
        ? `PASS ${entry.command}: exit ${String(run.status)}`
        : `XPASS ${entry.command}: update table`,
    );
    return xf === undefined ? "pass" : "xpass";
  }
  console.log(`XFAIL ${entry.command}: ${xf?.reason ?? ""}`);
  return "xfail";
}

function runRow(sb: Sb, entry: CommandCase, ledger: string, timeouts: TimeoutConfig): Verdict {
  const before = snapshotAll(sb.roots, sb.realHome, sb.skip);
  const args = [entry.command, ...entry.args.map((a) => a.replaceAll("{ledger}", ledger))];
  const run = spawnSync("sh", [sb.staged, ...args], {
    cwd: sb.workDir,
    env: { ...sb.baseEnv, ...entry.env },
    encoding: "utf8",
    timeout: timeoutFor(timeouts, `row:${entry.command}`),
    killSignal: "SIGKILL",
  });
  const c = `${run.stdout}${run.stderr}`;
  const contract = checkContract(entry, run, c, sb.homeDir);
  const xf = entry.xfail;
  const mismatch =
    xf === undefined || contract.length === 0
      ? undefined
      : run.status === xf.exit &&
          run.stdout === xf.stdout &&
          isDispatchEnoent(run.stderr, sb.skillDir)
        ? verifyHybrid(sb, entry, args, timeoutFor(timeouts, `hybrid:${entry.command}`))
        : "xfail signature mismatch";
  const after = snapshotAll(sb.roots, sb.realHome, sb.skip);
  const leaks = diffMaps(before.map, after.map);
  const fatal = [
    before.error ?? after.error,
    run.error ? `spawn error: ${run.error.message}` : undefined,
    run.status === null ? "process terminated by signal or timeout" : undefined,
    c.includes("Traceback (most recent call last):") ? "printed Python traceback" : undefined,
    c.includes("\n    at ") ? "printed JS stack trace" : undefined,
    leaks.length > 0 ? `wrote outside HOME: ${leaks.slice(0, 20).join(", ")}` : undefined,
  ].filter((x): x is string => x !== undefined);
  return report(entry, run, fatal, contract, mismatch);
}

function main(): number {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  const timeouts = resolveTimeouts();
  const checkRoot = process.env.AO_SMOKE_SELF_CHECK_ROOT ?? "/";
  const checkPath = process.env.AO_SMOKE_SELF_CHECK_PATH ?? process.env.PATH ?? "/usr/bin:/bin";
  const found = selfCheck(
    checkRoot,
    checkPath,
    process.env.AO_SMOKE_SELF_CHECK_SH ?? "/bin/sh",
    timeoutFor(timeouts, "self-check"),
  );
  if (found.length > 0) {
    console.error(`FAIL self-check: python interpreter present: ${found.join(", ")}`);
    return 1;
  }
  console.log(
    `PASS self-check: no python interpreter in ${checkRoot} (-xdev) or PATH (other mounts such as /__t are unreachable via sandbox PATH=binDir)`,
  );
  const scratch = fs.mkdtempSync(join(tmpdir(), "ao-no-py-"));
  try {
    const sb = setupSandbox(scratch, args.bundle, args.launcher);
    const initial = snapshotAll(sb.roots, sb.realHome, sb.skip);
    if (initial.error !== undefined) {
      console.error(`FAIL snapshot: ${initial.error}`);
      return 1;
    }
    const ledger = join(sb.homeDir, "ledger.jsonl");
    const counts: Record<Verdict, number> = { pass: 0, xfail: 0, xpass: 0, fail: 0 };
    for (const entry of COMMANDS) counts[runRow(sb, entry, ledger, timeouts)] += 1;
    console.log(
      `Summary: ${counts.pass} pass, ${counts.xfail} xfail, ${counts.xpass} xpass, ${counts.fail} fail`,
    );
    const pinFile = join(dirname(args.launcher), "engine-node.txt");
    const ver = fs.existsSync(pinFile)
      ? (fs.readFileSync(pinFile, "utf8").trim().split(/\s+/u)[0] ?? "")
      : "";
    if ((counts.fail > 0 || counts.xpass > 0) && ver !== "" && !KNOWN_ENGINE_VERSIONS.has(ver))
      console.error(`update table for engine ${ver}`);
    return counts.fail > 0 || counts.xpass > 0 ? 1 : 0;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

process.exitCode = main();
