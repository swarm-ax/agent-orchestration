// Reusable twin-copy case-table runner (#618). Lanes add a small TS rows file under
// `engine/tooling/parity/twin/rows/<lane>.ts` exporting `cases: readonly TwinCase[]` (no
// harness edits) and run before review round 1:
//   pnpm -C engine exec node tooling/parity/twin/cases.ts --rows tooling/parity/twin/rows/<lane>.ts --base origin/main
// Omit `--rows` to run every `rows/*.ts` file; pass `--case <name>` to reproduce one row.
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
export type CaseResult = { name: string; failure?: string; reproduce: string };

const lines = (r: string) => {
  const p = join(r, "config/ledger.jsonl");
  return fs.existsSync(p) ? fs.readFileSync(p, "utf8").split("\n").filter(Boolean) : [];
};

function setupCase(row: ev.TwinCase, dir: string, ro: readonly string[]) {
  const [home, work] = [join(dir, "home"), join(dir, "work")];
  const cfg = join(home, ".config/agent-orchestration");
  const state = join(home, ".local/state/agent-orchestration");
  let tok: Record<string, string> = { home, config: cfg, state, work };
  for (const d of [cfg, state, work]) fs.mkdirSync(d, { recursive: true });
  if (row.setup?.git === true) {
    const sh =
      "git init -q && git remote add origin https://github.com/acme/widget.git && git -c user.name=F -c user.email=f@e.invalid commit --allow-empty -qm b && git tag base && git -c user.name=F -c user.email=f@e.invalid commit --allow-empty -qm h && git update-ref refs/remotes/origin/main base && git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main && git rev-parse base HEAD";
    const out = spawnSync("sh", ["-c", sh], { cwd: work, encoding: "utf8" });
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
  const real: Real = { config: cfg, state, work, ro };
  return { real, home, cwd: work, argv: row.argv.map(sub) };
}

export function runCases(cases: readonly ev.TwinCase[], options: CasesOptions = {}): CaseResult[] {
  lowerPriorityLocally();
  if (!bwrapWorks()) throw new Error(REFUSAL);
  const slot = acquireVerifySlot("replay");
  const suiteDir = fs.mkdtempSync(join(options.scratch ?? defaultScratchRoot(), "ao-twin-cases-"));
  try {
    const ref =
      options.base ??
      (spawnSync("git", ["rev-parse", "--verify", "origin/main"], { cwd: ROOT }).status === 0
        ? "origin/main"
        : "HEAD");
    const baseDir = options.baseEngine ? undefined : join(suiteDir, "base");
    if (baseDir !== undefined) {
      fs.mkdirSync(baseDir, { recursive: true });
      const cmd =
        'git archive "$1" engine skills/agent-orchestration .claude-plugin | tar -xf - -C "$2"';
      const res = spawnSync("sh", ["-c", cmd, "sh", ref, baseDir], { cwd: ROOT, encoding: "utf8" });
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
    const pySpec: EngineSpec = {
      command: [
        "python3",
        "-I",
        options.orch ?? join(ROOT, "skills/agent-orchestration/scripts/orch.py"),
      ],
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
        const ids = ev.seedIds(
          work.python.root,
          [home, cwd, ...argv],
          cwd,
          [work.python, work.again, work.engine].map((c) => bound(c, real)),
        );
        const env: Record<string, string> = { HOME: home, ...ENV, ...row.setup?.env };
        const runSide = (copy: Copy, spec: EngineSpec, isEng: boolean): ev.RunPair => {
          const [bin, stub] = [join(copy.tmp, ".twin-bin"), join(copy.tmp, ".stub.py")];
          fs.mkdirSync(bin, { recursive: true });
          fs.writeFileSync(join(bin, "gh"), `${GH_HDR}${row.setup?.gh ?? "exit 1"}\n`, {
            mode: 0o755,
          });
          fs.chmodSync(join(bin, "gh"), 0o755);
          fs.writeFileSync(stub, STUB_PY);
          const PATH = `${bin}:${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`;
          return ([0, 1] as const).map((p) => {
            const [fLog, mark] = [join(copy.tmp, `.f-${p}`), join(copy.tmp, `.b-${p}`)];
            const [before, prev] = [ev.snapshot(copy.root), lines(copy.root).length];
            const bridge = isEng ? { AO_PYTHON_CLI: stub, AO_TWIN_BRIDGE_MARK: mark } : {};
            const e = { ...env, PATH, AO_TWIN_FORGE_LOG: fLog, ...bridge, ...spec.env };
            const ran = inBox(
              copy,
              real,
              { cwd, env: e, command: [...spec.command, ...argv] },
              60_000,
            );
            const after = ev.snapshot(copy.root, before);
            const defer = isEng
              ? ev.detectDefer(ran.exit, ran.stdout, ran.stderr, fs.existsSync(mark))
              : { deferred: false };
            const forgeCalls = fs.existsSync(fLog)
              ? ev.parseForgeLog(fs.readFileSync(fLog, "utf8"))
              : [];
            return {
              ...ran,
              root: copy.root,
              before,
              after,
              ...defer,
              touched: ev.touched(before, after),
              ledgerAdded: lines(copy.root).slice(prev),
              forgeCalls,
            };
          }) as unknown as ev.RunPair;
        };
        const hasFlag = (f: string) => argv.some((a) => a === f || a.startsWith(`${f}=`));
        const start = Date.now();
        const py = runSide(work.python, pySpec, false);
        const base = runSide(work.again, baseSpec, true);
        const cand = runSide(work.engine, candSpec, true);
        const win = hasFlag("--now") ? null : { start, end: Date.now() };
        const f = ev.evaluateCase(row, py, base, cand, win, ids, hasFlag("--idempotency-key"));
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
  const [S, M] = [{ type: "string" } as const, { type: "string", multiple: true } as const];
  const { values: v } = parseArgs({
    options: { rows: M, base: S, case: M, scratch: S },
    strict: true,
  });
  const dir = join(import.meta.dirname, "rows");
  const all = fs
    .readdirSync(dir)
    .flatMap((n) => (n.endsWith(".ts") && !n.endsWith(".test.ts") ? [join(dir, n)] : []))
    .sort();
  const files =
    v.rows !== undefined && v.rows.length > 0 ? v.rows.map((g) => resolve(process.cwd(), g)) : all;
  const filter = v.case ? new Set(v.case) : undefined;
  Promise.all(
    files.map(async (f) => ({ f, mod: (await import(f)) as { cases: ev.TwinCase[] } })),
  ).then(
    (mods) => {
      let [failed, total] = [0, 0];
      for (const { f, mod } of mods) {
        const selected = mod.cases.filter((r) => !filter || filter.has(r.name));
        if (selected.length === 0) continue;
        const label = f.replace(`${ROOT}/engine/`, "");
        for (const res of runCases(selected, {
          base: v.base,
          scratch: v.scratch,
          rowsLabel: label,
        })) {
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
      process.stdout.write(`twin cases: ${total - failed} passed, ${failed} failed\n`);
      process.exitCode = total === 0 ? 2 : failed === 0 ? 0 : 1;
    },
    (e: unknown) => {
      process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
      process.exitCode = 1;
    },
  );
}
