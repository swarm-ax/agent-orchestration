// Reusable twin-copy case-table runner (#618). Lanes add `engine/tooling/parity/twin/rows/<lane>.ts`
// exporting `cases: readonly TwinCase[]` (no harness edits) and run before review round 1:
//   pnpm -C engine exec node tooling/parity/twin/cases.ts --rows tooling/parity/twin/rows/<lane>.ts --base origin/main
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { acquireVerifySlot, lowerPriorityLocally } from "../../local-priority.ts";
import { defaultScratchRoot } from "../../scratch-dir.ts";
import { shellQuote } from "../shell.ts";
import { bound, bwrapWorks, inBox, REFUSAL, type Copy, type Real } from "./box.ts";
import * as ev from "./cases-eval.ts";
import { ensureAgain, removeWorkdir, workdir } from "./copies.ts";

export { type CaseSetup, type ExpectedClass, type TwinCase } from "./cases-eval.ts";
export const MINIMAL_ASSETS =
  "version: 1\nupdated: 2026-11-20T09:00:00+00:00\npreferences: {}\nproviders: []\n";

const ROOT = resolve(import.meta.dirname, "../../../..");
const GH_HDR =
  "#!/bin/sh\n{ printf 'CALL'; for a in \"$@\"; do printf '\\0%s' \"$a\"; done; printf '\\0\\0'; } >> \"$AO_TWIN_FORGE_LOG\"\n";
const STUB_PY =
  'import os, pathlib, sys\npathlib.Path(os.environ["AO_TWIN_BRIDGE_MARK"]).write_text("1")\nsys.exit(97)\n';
const ENV = { LANG: "C.UTF-8", AO_NO_DAEMON: "1", AO_HOST_ID: "twin-fixture" };
export type EngineSpec = {
  command: readonly string[];
  env?: Record<string, string>;
  ro?: readonly string[];
};
export type CasesOptions = {
  base?: string | undefined;
  scratch?: string | undefined;
  orch?: string | undefined;
  candidate?: EngineSpec | undefined;
  baseEngine?: EngineSpec | undefined;
  rowsLabel?: string | undefined;
};

const readLedger = (r: string) => {
  const p = join(r, "config/ledger.jsonl");
  return fs.existsSync(p) ? fs.readFileSync(p) : Buffer.alloc(0);
};

function setupCase(row: ev.TwinCase, dir: string, ro: readonly string[]) {
  const [home, work] = [join(dir, "home"), join(dir, "work")];
  const cfg = join(home, ".config/agent-orchestration");
  const state = join(home, ".local/state/agent-orchestration");
  for (const d of [cfg, state, work]) fs.mkdirSync(d, { recursive: true });
  let tok: Record<string, string> = { home, config: cfg, state, work };
  if (row.setup?.git === true) {
    const PATH = process.env.PATH ?? "/usr/bin:/bin";
    const sh =
      "git init -q && git remote add origin https://github.com/acme/widget.git && git -c user.name=F -c user.email=f@e.invalid commit --allow-empty -qm b && git tag base && git -c user.name=F -c user.email=f@e.invalid commit --allow-empty -qm h && git update-ref refs/remotes/origin/main base && git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main && git rev-parse base HEAD";
    const gitEnv = {
      HOME: home,
      PATH,
      ...ENV,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    };
    const opt = { cwd: work, env: gitEnv, encoding: "utf8" as const };
    const out = spawnSync("sh", ["-c", sh], opt);
    if (out.status !== 0) throw new Error(`git init failed: ${out.stderr}`);
    const [base = "", head = ""] = out.stdout.trim().split("\n");
    tok = { ...tok, base, head };
  }
  const sub = (s: string) =>
    Object.entries(tok).reduce((a, [k, v]) => a.replaceAll(`{${k}}`, v), s);
  for (const [r, files] of [
    [cfg, row.setup?.config],
    [state, row.setup?.state],
  ] as const)
    for (const [rel, raw] of Object.entries(files ?? {})) {
      fs.mkdirSync(dirname(join(r, rel)), { recursive: true });
      fs.writeFileSync(join(r, rel), sub(raw));
    }
  return {
    real: { config: cfg, state, work, ro } satisfies Real,
    home,
    cwd: work,
    argv: row.argv.map(sub),
  };
}

export function runCases(
  cases: readonly ev.TwinCase[],
  options: CasesOptions = {},
): { name: string; failure?: string; reproduce: string }[] {
  lowerPriorityLocally();
  if (!bwrapWorks()) throw new Error(REFUSAL);
  const slot = acquireVerifySlot("replay");
  const suiteDir = fs.mkdtempSync(join(options.scratch ?? defaultScratchRoot(), "ao-twin-cases-"));
  try {
    const hasMain =
      spawnSync("git", ["rev-parse", "--verify", "origin/main"], { cwd: ROOT }).status === 0;
    const ref = options.base ?? (hasMain ? "origin/main" : "HEAD");
    const baseDir = options.baseEngine ? undefined : join(suiteDir, "base");
    if (baseDir !== undefined) {
      fs.mkdirSync(baseDir, { recursive: true });
      const arch =
        'git archive "$1" engine skills/agent-orchestration .claude-plugin | tar -xf - -C "$2"';
      const res = spawnSync("sh", ["-c", arch, "sh", ref, baseDir], {
        cwd: ROOT,
        encoding: "utf8",
      });
      if (res.status !== 0) throw new Error(`extract ${ref} failed: ${res.stderr}`);
    }
    const ts = (r: string): EngineSpec => ({
      command: [process.execPath, join(r, "engine/src/cli.ts")],
      env: {
        AO_ENGINE: "ts",
        AO_ALLOW_PYTHON: "0",
        AO_SKILL_DIR: join(r, "skills/agent-orchestration"),
      },
    });
    const orch = options.orch ?? join(ROOT, "skills/agent-orchestration/scripts/orch.py");
    const pySpec: EngineSpec = {
      command: ["python3", "-I", orch],
      env: { _AO_HANDED_OFF: "1", AO_ENGINE: "python" },
    };
    const [baseSpec, candSpec] = [
      options.baseEngine ?? ts(baseDir ?? ""),
      options.candidate ?? ts(ROOT),
    ];
    const ro = [
      baseDir,
      ...(options.baseEngine?.ro ?? []),
      ...(options.candidate?.ro ?? []),
    ].filter((x): x is string => x !== undefined);
    return cases.map((row, i) => {
      const { real, home, cwd, argv } = setupCase(row, join(suiteDir, `c-${i}`), ro);
      const work = workdir(real, suiteDir);
      try {
        ensureAgain(work);
        const views = [work.python, work.again, work.engine].map((c) => bound(c, real));
        const ids = ev.seedIds(work.python.root, [home, cwd, ...argv], cwd, views);
        const env: Record<string, string> = { HOME: home, ...ENV, ...row.setup?.env };
        const runSide = (copy: Copy, spec: EngineSpec, isEng: boolean): ev.RunPair => {
          const [bin, stub] = [join(copy.tmp, ".twin-bin"), join(copy.tmp, ".stub.py")];
          fs.mkdirSync(bin, { recursive: true });
          const ghPath = join(bin, "gh");
          fs.writeFileSync(ghPath, `${GH_HDR}${row.setup?.gh ?? "exit 1"}\n`);
          fs.chmodSync(ghPath, 0o755);
          fs.writeFileSync(stub, STUB_PY);
          const PATH = `${bin}:${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`;
          return ([0, 1] as const).map((p) => {
            const [fLog, mark] = [join(copy.tmp, `.f-${p}`), join(copy.tmp, `.b-${p}`)];
            const [before, prev] = [ev.snapshot(copy.root), readLedger(copy.root)];
            const bridge = isEng ? { AO_PYTHON_CLI: stub, AO_TWIN_BRIDGE_MARK: mark } : {};
            const e = { ...env, PATH, AO_TWIN_FORGE_LOG: fLog, ...bridge, ...spec.env };
            const cmd = [...spec.command, ...argv];
            const ran = inBox(copy, real, { cwd, env: e, command: cmd }, 60_000);
            const [after, next] = [ev.snapshot(copy.root, before), readLedger(copy.root)];
            const prefixOk = next.subarray(0, prev.length).equals(prev);
            const raw = prefixOk ? next.subarray(prev.length).toString("utf8") : "";
            const added = raw === "" ? [] : raw.split("\n");
            const hasMark = fs.existsSync(mark);
            const defer = isEng
              ? ev.detectDefer(ran.exit, ran.stdout, ran.stderr, hasMark)
              : { deferred: false };
            const logText = fs.existsSync(fLog) ? fs.readFileSync(fLog, "utf8") : "";
            const forgeCalls = ev.parseForgeLog(logText);
            const touched = ev.touched(before, after);
            const rowRes = { ...ran, root: copy.root, before, after, ...defer };
            const meta = { touched, ledgerPrefixOk: prefixOk, ledgerAdded: added, forgeCalls };
            return { ...rowRes, ...meta };
          }) as unknown as ev.RunPair;
        };
        const flag = (f: string) => argv.some((a) => a === f || a.startsWith(`${f}=`));
        const start = Date.now();
        const py = runSide(work.python, pySpec, false);
        const base = runSide(work.again, baseSpec, true);
        const cand = runSide(work.engine, candSpec, true);
        const win = flag("--now") ? null : { start, end: Date.now() };
        const f = ev.evaluateCase(row, py, base, cand, win, ids, flag("--idempotency-key"));
        const r = options.rowsLabel !== undefined ? ` --rows ${shellQuote(options.rowsLabel)}` : "";
        const reproduce = `pnpm -C engine exec node tooling/parity/twin/cases.ts${r} --base ${shellQuote(ref)} --case ${shellQuote(row.name)}`;
        return { name: row.name, ...(f === undefined ? {} : { failure: f }), reproduce };
      } finally {
        removeWorkdir(work);
      }
    });
  } finally {
    try {
      fs.rmSync(suiteDir, { recursive: true, force: true });
    } finally {
      slot.release();
    }
  }
}

if (import.meta.main) {
  const run = async () => {
    const [S, M] = [{ type: "string" } as const, { type: "string", multiple: true } as const];
    const opts = { options: { rows: M, base: S, case: M, scratch: S }, strict: true } as const;
    const { values: v } = parseArgs(opts);
    const dir = join(import.meta.dirname, "rows");
    const isRow = (n: string) => n.endsWith(".ts") && !n.endsWith(".test.ts");
    const all = fs.readdirSync(dir).filter(isRow).sort();
    const rawRows = v.rows ?? [];
    const files =
      rawRows.length > 0
        ? rawRows.map((g) => resolve(process.cwd(), g))
        : all.map((n) => join(dir, n));
    const filter = v.case ? new Set(v.case) : undefined;
    let [failed, total] = [0, 0];
    for (const file of files) {
      const mod = (await import(file).catch(() => undefined)) as { cases?: unknown } | undefined;
      if (!Array.isArray(mod?.cases))
        throw new Error(`cannot load ${file}; action: pass a TS file exporting cases`);
      const selected = (mod.cases as ev.TwinCase[]).filter((r) => !filter || filter.has(r.name));
      if (selected.length === 0) continue;
      const label = file.replace(`${ROOT}/engine/`, "");
      const opt = { base: v.base, scratch: v.scratch, rowsLabel: label };
      for (const res of runCases(selected, opt)) {
        total++;
        if (res.failure === undefined) process.stdout.write(`PASS [${label}] ${res.name}\n`);
        else {
          failed++;
          process.stderr.write(
            `FAIL [${label}] ${res.name}: ${res.failure}\n  reproduce: ${res.reproduce}\n`,
          );
        }
      }
    }
    if (total === 0)
      throw new Error("no matching cases selected; action: pass a valid --case name");
    process.stdout.write(`twin cases: ${total - failed} passed, ${failed} failed\n`);
    process.exitCode = failed === 0 ? 0 : 1;
  };
  void run().catch((e: unknown) => {
    const msg = e instanceof Error ? e.message : String(e);
    process.stderr.write(msg.startsWith("error:") ? `${msg}\n` : `error: ${msg}\n`);
    process.exitCode = msg === REFUSAL ? 1 : 2;
  });
}
