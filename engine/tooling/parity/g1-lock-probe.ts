// Reusable G1-lock deterministic contention probe for select, dispatch-check, review-round, land-check.
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

import { reviewsLockPath } from "../../src/commands/landing/forge/state-files.ts";
import {
  createProbeFixture,
  gitCommonConfig,
  initPermanentLock,
  injectMutations,
} from "./g1-lock-fixture.ts";

export type ProbeReport = {
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly expectedExit: number;
  readonly holdMs: number;
  readonly elapsedMs: number;
  readonly postReleaseMs: number;
  readonly lockHoldMs: number;
  readonly maxLockHoldMs: number;
  readonly invalidations: number;
  readonly defers: number;
  readonly retries: number;
  readonly injections: readonly string[];
  readonly failure?: string;
};

export type ProbeArgs = {
  ledger?: string;
  plansDir?: string;
  repoDir?: string;
  cwd?: string;
  stateDir?: string;
  fixture?: "select" | "dispatch-check";
  holdMs: number;
  injectDelayMs?: number;
  maxLockHoldMs: number;
  expectExit: number;
  noPythonStub: boolean;
  json: boolean;
  command: string[];
};

const USAGE = `Usage: node engine/tooling/parity/g1-lock-probe.ts [options] [-- <bin> [args...]]
Options:
  --ledger <path>           Path to ledger.jsonl (required unless --fixture)
  --plans-dir <path>        Path to plans/ (default: <dirname(ledger)>/plans)
  --repo-dir <path>         Path to git checkout (default: --cwd or cwd)
  --cwd <path>              Working directory for target command
  --state-dir <path>        XDG_STATE_HOME to inspect engine-calls JSONL
  --hold-ms <ms>            Exclusive lock hold duration in ms (default: 5000)
  --inject-delay-ms <ms>    Delay before injecting concurrent mutations
  --max-lock-hold-ms <ms>   Max target lock hold duration in ms (default: 20)
  --expect-exit <code>      Expected target exit code (default: 0)
  --fixture <kind>          Built-in fixture: select | dispatch-check
  --no-python-stub          Do not inject fail-loud python3 stub on PATH
  --json                    Print machine-readable JSON report`;

const STRING_FLAGS: Readonly<
  Record<string, "ledger" | "plansDir" | "repoDir" | "cwd" | "stateDir">
> = {
  "--ledger": "ledger",
  "--plans-dir": "plansDir",
  "--repo-dir": "repoDir",
  "--cwd": "cwd",
  "--state-dir": "stateDir",
};
const NUMBER_FLAGS: Readonly<
  Record<string, "holdMs" | "injectDelayMs" | "maxLockHoldMs" | "expectExit">
> = {
  "--hold-ms": "holdMs",
  "--inject-delay-ms": "injectDelayMs",
  "--max-lock-hold-ms": "maxLockHoldMs",
  "--expect-exit": "expectExit",
};

function applyFlag(out: ProbeArgs, arg: string, next: string | undefined): boolean {
  if (arg === "--json") {
    out.json = true;
    return false;
  }
  if (arg === "--no-python-stub") {
    out.noPythonStub = true;
    return false;
  }
  if (arg === "--fixture") {
    if (next !== "select" && next !== "dispatch-check")
      throw new Error(`--fixture must be select or dispatch-check, got ${next ?? ""}`);
    out.fixture = next;
    return true;
  }
  const sKey = STRING_FLAGS[arg];
  if (sKey !== undefined) {
    out[sKey] = next ?? "";
    return true;
  }
  const nKey = NUMBER_FLAGS[arg];
  if (nKey !== undefined) {
    out[nKey] = Number(next);
    return true;
  }
  throw new Error(`Unknown argument: ${arg}`);
}

function parseArgs(argv: readonly string[]): ProbeArgs | null {
  const out: ProbeArgs = {
    holdMs: 5000,
    maxLockHoldMs: 20,
    expectExit: 0,
    noPythonStub: false,
    json: false,
    command: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "--") {
      out.command = argv.slice(i + 1);
      break;
    }
    if (arg === "--help" || arg === "-h") return null;
    if (applyFlag(out, arg, argv[i + 1])) i++;
  }
  if (!Number.isFinite(out.holdMs) || out.holdMs < 0) throw new Error("invalid --hold-ms");
  if (!Number.isFinite(out.maxLockHoldMs) || out.maxLockHoldMs <= 0)
    throw new Error("invalid --max-lock-hold-ms");
  return out;
}

function hasWriteLockOnInode(inode: number, excludePid: number): boolean {
  try {
    for (const line of readFileSync("/proc/locks", "utf8").split("\n")) {
      if (!line.includes("WRITE") || !line.includes(`:${inode} `)) continue;
      const pid = Number(line.trim().split(/\s+/u)[4]);
      if (Number.isInteger(pid) && pid !== excludePid) return true;
    }
  } catch {
    /* non-Linux or unreadable /proc/locks */
  }
  return false;
}

function readCallTelemetry(stateDir: string | undefined): {
  defers: number;
  invalidations: number;
  reasons: string[];
} {
  if (stateDir === undefined) return { defers: 0, invalidations: 0, reasons: [] };
  const dir = join(stateDir, "agent-orchestration", "engine-calls");
  if (!existsSync(dir)) return { defers: 0, invalidations: 0, reasons: [] };
  let [defers, invalidations] = [0, 0];
  const reasons: string[] = [];
  for (const name of readdirSync(dir).filter((f) => f.endsWith(".jsonl"))) {
    for (const line of readFileSync(join(dir, name), "utf8").split("\n")) {
      if (line.trim() === "") continue;
      const row = JSON.parse(line) as Record<string, unknown>;
      if (typeof row.defer === "string") {
        defers++;
        reasons.push(row.defer);
        if (row.defer.includes("changed meanwhile")) invalidations++;
      }
    }
  }
  return { defers, invalidations, reasons };
}

async function sampleLockHold(
  lockInode: number,
  isDone: () => boolean,
  getExitAt: () => number,
): Promise<{ acquisitions: number; maxHoldMs: number }> {
  let [acquisitions, active, curStart, maxHoldMs] = [0, false, 0, 0];
  while (!isDone()) {
    const held = hasWriteLockOnInode(lockInode, process.pid);
    const now = globalThis.performance.now();
    if (held && !active) {
      acquisitions++;
      active = true;
      curStart = now;
    } else if (!held && active) {
      maxHoldMs = Math.max(maxHoldMs, now - curStart);
      active = false;
    }
    await delay(1);
  }
  if (active) maxHoldMs = Math.max(maxHoldMs, getExitAt() - curStart);
  return { acquisitions, maxHoldMs };
}

function firstDefined(...values: (string | undefined)[]): string {
  return values.find((v) => v !== undefined && v !== "") ?? "";
}

function resolveRunConfig(args: ProbeArgs, fix: ReturnType<typeof createProbeFixture> | undefined) {
  const rawLedger = firstDefined(args.ledger, fix?.ledger);
  if (rawLedger === "") throw new Error("--ledger or --fixture is required");
  const realLedger = realpathSync.native(resolve(rawLedger));
  const plansDir = resolve(
    firstDefined(args.plansDir, fix?.plansDir, join(dirname(realLedger), "plans")),
  );
  const repoDir = resolve(firstDefined(args.repoDir, fix?.repoDir, args.cwd, process.cwd()));
  const cwd = resolve(firstDefined(args.cwd, fix?.cwd, repoDir));
  const command = args.command.length > 0 ? args.command : [...(fix?.defaultCommand ?? [])];
  if (command.length === 0) throw new Error("target command required after -- (or use --fixture)");
  return {
    realLedger,
    plansDir,
    cwd,
    stateDir: args.stateDir ?? fix?.stateDir,
    command,
    gitConfig: gitCommonConfig(repoDir),
  };
}

function buildChildEnv(
  base: Readonly<Record<string, string | undefined>>,
  stubDir: string | undefined,
) {
  const env: Record<string, string | undefined> = { ...base };
  if (stubDir !== undefined) {
    const pyStub = join(stubDir, "python3");
    writeFileSync(pyStub, "#!/bin/sh\nexit 97\n");
    chmodSync(pyStub, 0o755);
    env.PATH = `${stubDir}:${env.PATH ?? ""}`;
  }
  return env;
}

export async function runProbe(args: ProbeArgs): Promise<ProbeReport> {
  const fix = args.fixture === undefined ? undefined : createProbeFixture(args.fixture);
  const stubDir = args.noPythonStub
    ? undefined
    : realpathSync.native(mkdtempSync(join(tmpdir(), "g1-lock-stub-")));
  try {
    const cfg = resolveRunConfig(args, fix);
    const lockPath = reviewsLockPath(cfg.realLedger);
    initPermanentLock(lockPath);
    const lockInode = statSync(lockPath).ino;
    const db = new DatabaseSync(lockPath);
    db.exec("PRAGMA journal_mode=DELETE;");
    chmodSync(lockPath, 0o600);
    db.exec("BEGIN EXCLUSIVE;");
    const lockStart = globalThis.performance.now();

    const [bin, ...cmdArgs] = cfg.command;
    const child = spawn(bin ?? "", cmdArgs, {
      cwd: cfg.cwd,
      env: buildChildEnv(fix?.env ?? process.env, stubDir),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let [stdout, stderr, done, exitCode, exitAt] = ["", "", false, null as number | null, 0];
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
    const exited = new Promise<void>((res) => {
      child.on("close", (code) => {
        [done, exitCode, exitAt] = [true, code, globalThis.performance.now()];
        res();
      });
    });

    const injectDelay = args.injectDelayMs ?? Math.min(500, Math.floor(args.holdMs / 5));
    await Promise.race([delay(injectDelay), exited]);
    const injections = injectMutations(cfg.realLedger, cfg.plansDir, cfg.gitConfig);
    const remaining = Math.max(0, args.holdMs - (globalThis.performance.now() - lockStart));
    if (!done && remaining > 0) await Promise.race([delay(remaining), exited]);

    db.exec("ROLLBACK;");
    db.close();
    const releaseAt = globalThis.performance.now();

    const sampled = await sampleLockHold(
      lockInode,
      () => done,
      () => exitAt,
    );
    await exited;
    const telemetry = readCallTelemetry(cfg.stateDir);
    const defers = telemetry.defers + (exitCode === 97 ? 1 : 0);
    const retries = Math.max(0, sampled.acquisitions - 1);
    const invalidations = telemetry.invalidations + retries;
    const lockHoldMs = Number(sampled.maxHoldMs.toFixed(2));
    const postReleaseMs = Number((exitAt - releaseAt).toFixed(2));
    const elapsedMs = Number((exitAt - lockStart).toFixed(2));
    const ok =
      exitCode === args.expectExit &&
      postReleaseMs >= 0 &&
      defers === 0 &&
      invalidations === 0 &&
      retries === 0 &&
      lockHoldMs < args.maxLockHoldMs;
    return {
      ok,
      exitCode,
      expectedExit: args.expectExit,
      holdMs: args.holdMs,
      elapsedMs,
      postReleaseMs,
      lockHoldMs,
      maxLockHoldMs: args.maxLockHoldMs,
      invalidations,
      defers,
      retries,
      injections,
      ...(ok
        ? {}
        : {
            failure: `reasons=${JSON.stringify(telemetry.reasons)} stdout=${stdout.trim()} stderr=${stderr.trim()}`,
          }),
    };
  } finally {
    if (fix !== undefined) rmSync(fix.root, { recursive: true, force: true });
    if (stubDir !== undefined) rmSync(stubDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed === null) {
    console.log(USAGE);
  } else {
    const report = await runProbe(parsed);
    if (parsed.json) console.log(JSON.stringify(report, null, 2));
    else
      console.log(
        `G1-lock ${report.ok ? "PASS" : "FAIL"}: exit=${String(report.exitCode)} hold=${report.holdMs}ms ` +
          `postRelease=${report.postReleaseMs}ms lockHold=${report.lockHoldMs}ms (<${report.maxLockHoldMs}ms) ` +
          `invalidations=${report.invalidations} defers=${report.defers} retries=${report.retries}`,
      );
    if (!report.ok) {
      if (report.failure !== undefined) console.error(report.failure);
      process.exitCode = 1;
    }
  }
}
