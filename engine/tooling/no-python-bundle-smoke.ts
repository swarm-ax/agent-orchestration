// Watches repoRoot (top-level .git/node_modules), workDir, tmpDir, stage/bin/trap-bin, tmpdir(),
// /dev/shm, /var/tmp, and real HOME with a fail-closed 100k-entry cap. /run is not watched.
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  COMMANDS,
  diffMaps,
  firstLine,
  reapSession,
  snapshotAll,
  type CommandCase,
} from "./no-python-bundle-smoke-cases.ts";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/u, "");
const USAGE = "Usage: node engine/tooling/no-python-bundle-smoke.ts [--bundle P] [--launcher P]";
const MIN_TOOLS =
  "sh bash git dirname readlink uname stat cat grep sed awk cut tr wc mktemp mv rm mkdir rmdir chmod cp ln touch date find env id busybox sha256sum shasum sleep head tail setsid";
const TIMEOUT_MS = 20_000;
type Verdict = "pass" | "xfail" | "xpass" | "fail";
type Sb = ReturnType<typeof setupSandbox>;

function parseArgs(argv: readonly string[]): { bundle: string; launcher: string; help: boolean } {
  const res = {
    bundle: join(repoRoot, "skills/agent-orchestration/scripts/engine.mjs"),
    launcher: join(repoRoot, "skills/agent-orchestration/scripts/orch"),
    help: argv.includes("--help") || argv.includes("-h"),
  };
  for (let i = 0; !res.help && i < argv.length; i += 2) {
    const [a, v] = [argv[i], argv[i + 1]];
    if ((a !== "--bundle" && a !== "--launcher") || v === undefined || v === "")
      throw new Error(`Invalid arg\n${USAGE}`);
    res[a === "--bundle" ? "bundle" : "launcher"] = resolve(v);
  }
  return res;
}

function hashDir(root: string, out = new Map<string, string>()): Map<string, string> {
  if (!fs.existsSync(root)) return out;
  const info = fs.lstatSync(root, { bigint: true });
  const id = `${info.mode}:${info.ino}:${info.ctimeNs}`;
  if (!info.isDirectory()) {
    const body = info.isSymbolicLink()
      ? `l:${id}`
      : `f:${id}:${info.size}:${createHash("sha256").update(fs.readFileSync(root)).digest("hex")}`;
    return out.set(root, body);
  }
  out.set(root, `d:${id}`);
  for (const e of fs.readdirSync(root)) hashDir(join(root, e), out);
  return out;
}

function hashProtected(sb: Sb): Map<string, string> {
  const m = [sb.stageDir, sb.binDir, sb.trapDir].reduce(
    (a, d) => hashDir(d, a),
    new Map<string, string>(),
  );
  const s = fs.lstatSync(sb.scratch, { bigint: true });
  return m.set(sb.scratch, `d:${s.mode}:${s.ino}:${s.ctimeNs}`);
}

function setupSandbox(scratch: string, bundle: string, launcher: string) {
  const binDir = join(scratch, "bin"),
    trapDir = join(scratch, "trap-bin"),
    stageDir = join(scratch, "stage"),
    homeDir = join(scratch, "home"),
    tmpDir = join(scratch, "tmp"),
    workDir = join(scratch, "work");
  const marker = join(scratch, "python-called.log");
  for (const d of [binDir, trapDir, homeDir, tmpDir, workDir]) fs.mkdirSync(d, { recursive: true });
  fs.symlinkSync(process.execPath, join(binDir, "node"));
  const pathDirs = (process.env.PATH ?? "/usr/bin:/bin").split(":").filter(Boolean);
  for (const tool of MIN_TOOLS.split(" ")) {
    const hit = pathDirs
      .map((d) => join(d, tool))
      .find((c) => fs.existsSync(c) && fs.statSync(c).isFile());
    if (hit !== undefined) fs.symlinkSync(hit, join(binDir, tool));
  }
  const trap = `#!/bin/sh\nprintf '%s %s\\n' "$0" "$*" >>"${marker}"\nprintf 'python trap\\n' >&2\nexit 127\n`;
  for (const name of ["python3", "python"])
    fs.writeFileSync(join(trapDir, name), trap, { mode: 0o755 });
  fs.writeFileSync(
    join(trapDir, "sitecustomize.py"),
    `import os,sys\nopen(${JSON.stringify(marker)},"a").write("sitecustomize:"+" ".join(sys.argv)+"\\n")\nos._exit(127)\n`,
  );
  fs.writeFileSync(marker, "");
  const ms = fs.lstatSync(marker, { bigint: true });
  const markerSig = `${ms.ino}:0:${ms.ctimeNs}`;
  const skillDir = join(stageDir, "skills/agent-orchestration");
  const scriptsDir = join(skillDir, "scripts");
  fs.mkdirSync(scriptsDir, { recursive: true });
  const srcScripts = dirname(launcher);
  const staged = join(scriptsDir, "orch");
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
    scratch,
    binDir,
    trapDir,
    stageDir,
    marker,
    markerSig,
    homeDir,
    tmpDir,
    workDir,
    staged,
    stagedBundle: join(scriptsDir, "engine.mjs"),
    baseEnv: {
      PATH: binDir,
      HOME: homeDir,
      TMPDIR: tmpDir,
      PYTHONPATH: trapDir,
      AO_OFFLINE: "1",
      LC_ALL: "C",
    },
    roots: [...new Set([repoRoot, scratch, workDir, tmpDir, ...sharedRoots])],
    realHome: process.env.HOME,
    skip,
  };
}

function markerIssue(marker: string, expected: string): string | undefined {
  if (!fs.existsSync(marker)) return "tampered trap marker (deleted)";
  const s = fs.lstatSync(marker, { bigint: true });
  if (!s.isFile()) return "tampered trap marker (not a regular file)";
  const text = fs.readFileSync(marker, "utf8").trim();
  if (text !== "") return `attempted to run Python: ${text}`;
  return `${s.ino}:${s.size}:${s.ctimeNs}` === expected ? undefined : "tampered trap marker";
}

function findRecord(dir: string, cmd: string): { stage?: unknown; defer?: unknown } | undefined {
  if (!fs.existsSync(dir)) return undefined;
  for (const rel of fs.readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    if (!rel.endsWith(".jsonl")) continue;
    for (const line of fs.readFileSync(join(dir, rel), "utf8").split(/\r?\n/u)) {
      if (line.trim() === "") continue;
      const row = JSON.parse(line) as { command?: string; stage?: unknown; defer?: unknown };
      if (row.command === cmd) return row;
    }
  }
  return undefined;
}

function verifyHybrid(sb: Sb, entry: CommandCase, args: readonly string[]): string | undefined {
  const xf = entry.xfail;
  if (xf === undefined) return undefined;
  const probeDir = fs.mkdtempSync(join(sb.homeDir, ".probe-"));
  const probeHome = join(probeDir, "home");
  fs.mkdirSync(probeHome);
  try {
    const env = {
      ...sb.baseEnv,
      ...entry.env,
      HOME: probeHome,
      AO_ENGINE: "hybrid",
      AO_PYTHON_CLI: join(sb.workDir, "missing.py"),
    };
    spawnSync(process.execPath, [sb.stagedBundle, ...args], {
      cwd: entry.cwd ?? sb.workDir,
      env,
      encoding: "utf8",
      timeout: TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    const stray = fs.readdirSync(probeDir).filter((n) => n !== "home");
    if (stray.length > 0) return `wrote outside hybrid HOME: ${stray.join(", ")}`;
    const rec = findRecord(join(probeHome, ".local/state/agent-orchestration"), entry.command);
    if (rec === undefined) return "xfail reason mismatch (no hybrid record)";
    return rec.stage !== xf.hybridStage || rec.defer !== xf.hybridDefer
      ? `xfail reason mismatch (got stage=${String(rec.stage)} defer=${JSON.stringify(rec.defer)})`
      : undefined;
  } finally {
    fs.rmSync(probeDir, { recursive: true, force: true });
  }
}

function checkFatal(
  run: SpawnSyncReturns<string>,
  c: string,
  sb: Sb,
  leaks: readonly string[],
  snapErr: string | undefined,
  left: readonly number[],
): string[] {
  return [
    snapErr,
    run.error ? `spawn error: ${run.error.message}` : undefined,
    run.status === null ? "process terminated by signal or timeout" : undefined,
    c.includes("Traceback (most recent call last):") ? "printed Python traceback" : undefined,
    c.includes("\n    at ") ? "printed JS stack trace" : undefined,
    markerIssue(sb.marker, sb.markerSig),
    left.length ? `leftover process(es) in session: ${left.join(", ")}` : undefined,
    leaks.length ? `wrote outside HOME: ${leaks.slice(0, 20).join(", ")}` : undefined,
  ].filter((x): x is string => x !== undefined);
}

function checkContract(e: CommandCase, run: SpawnSyncReturns<string>, c: string, home: string) {
  const out = (e.expectHomeFiles ?? [])
    .filter((r) => !fs.existsSync(join(home, r)))
    .map((r) => `missing HOME file: ${r}`);
  if (run.status !== e.expectedExit) out.push(`exit ${run.status ?? "null"}`);
  if (e.expectOutput !== "" && !c.includes(e.expectOutput)) out.push("missing output");
  if (c.includes("Cannot run Python dispatcher:")) out.push("Python dispatcher fallback");
  return out;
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
        ? `PASS ${entry.command}: exit ${run.status}`
        : `xpass: remove the xfail for ${entry.command} (${xf.reason})`,
    );
    return xf === undefined ? "pass" : "xpass";
  }
  console.log(`XFAIL ${entry.command}: ${xf?.reason ?? ""}`);
  return "xfail";
}

function runRow(sb: Sb, entry: CommandCase, ledger: string, prot: Map<string, string>): Verdict {
  const before = snapshotAll(sb.roots, sb.realHome, sb.skip);
  const args = [entry.command, ...entry.args.map((a) => a.replaceAll("{ledger}", ledger))];
  const sidFile = join(sb.homeDir, ".sid");
  const run = spawnSync(
    join(sb.binDir, "setsid"),
    ["-w", "sh", "-c", 'echo $$ >"$1"; shift; exec sh "$@"', "_", sidFile, sb.staged, ...args],
    {
      cwd: entry.cwd ?? sb.workDir,
      env: {
        ...sb.baseEnv,
        ...entry.env,
        PATH: entry.xfail ? sb.binDir : `${sb.binDir}:${sb.trapDir}`,
      },
      input: entry.stdin,
      encoding: "utf8",
      timeout: TIMEOUT_MS,
      killSignal: "SIGKILL",
    },
  );
  const sid = fs.existsSync(sidFile) ? fs.readFileSync(sidFile, "utf8").trim() : "";
  fs.rmSync(sidFile, { force: true });
  const leftover = reapSession(sid);
  const combined = `${run.stdout}${run.stderr}`;
  const contract = checkContract(entry, run, combined, sb.homeDir);
  const xf = entry.xfail;
  const mismatch =
    xf === undefined || contract.length === 0
      ? undefined
      : run.status === xf.exit && run.stdout === xf.stdout && run.stderr === xf.stderr
        ? verifyHybrid(sb, entry, args)
        : "xfail signature mismatch";
  const after = snapshotAll(sb.roots, sb.realHome, sb.skip);
  const leaks = [...diffMaps(before.map, after.map), ...diffMaps(prot, hashProtected(sb))];
  const fatal = checkFatal(run, combined, sb, leaks, before.error ?? after.error, leftover);
  return report(entry, run, fatal, contract, mismatch);
}

function runSmoke(bundle: string, launcher: string): number {
  const major = Number(process.versions.node.split(".")[0]);
  if (!Number.isInteger(major) || major < 26)
    throw new Error(`Node 26+ required (v${process.versions.node})`);
  for (const [p, l] of [
    [bundle, "bundle"],
    [launcher, "launcher"],
  ] as const) {
    fs.accessSync(p, fs.constants.R_OK);
    const st = fs.statSync(p);
    if (!st.isFile() || st.size === 0) throw new Error(`${l} missing or empty: ${p}`);
  }
  const scratch = fs.mkdtempSync(join(tmpdir(), "ao-no-python-"));
  const cleanup = () => fs.rmSync(scratch, { recursive: true, force: true });
  const onSignal = () => (cleanup(), (process.exitCode = 130));
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    const sb = setupSandbox(scratch, bundle, launcher);
    const probe = spawnSync("sh", ["-c", "command -v python3 || command -v python"], {
      cwd: sb.workDir,
      env: sb.baseEnv,
      encoding: "utf8",
      timeout: TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    if (probe.status === 0) {
      console.error(`FAIL sandbox: Python must not be on PATH (found: ${probe.stdout.trim()})`);
      return 1;
    }
    const prot = hashProtected(sb);
    const counts: Record<Verdict, number> = { pass: 0, xfail: 0, xpass: 0, fail: 0 };
    for (const e of COMMANDS) counts[runRow(sb, e, join(sb.homeDir, "ledger.jsonl"), prot)] += 1;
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
