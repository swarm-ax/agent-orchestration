// Control 5 chained cross-engine twin replay: runs ordered review-round / land-check chains
// in bwrap boxes over isolated copies (zero network, fake gh, never the real ledger), crossing
// engines mid-chain so each engine reads rows the other wrote, and comparing against an
// all-Python twin for permission divergences, second-order false passes, and write-before-defer.
import * as fs from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";

import { holdingLockDb } from "../../../src/commands/shared/lock-db.ts";
import { defaultScratchRoot } from "../../scratch-dir.ts";
import { isWriteGuardOutput } from "../write-guard.ts";
import { bwrapWorks, inBox, REFUSAL } from "./box.ts";
import { command, GIT_CONFIG, PATH, PYTHON_PATHS, pythonVeto } from "./case-process.ts";
import { snapshot, touched } from "./tree.ts";

export type StepEngine = "ts" | "python";

export interface ChainCtx {
  readonly base: string;
  readonly heads: readonly string[];
  readonly work: string;
  readonly home: string;
  readonly config: string;
}

export interface ChainStep {
  readonly label: string;
  readonly engine: StepEngine;
  readonly argv: (ctx: ChainCtx) => readonly string[];
}

export interface CrossScenario {
  readonly name: string;
  readonly direction: "ts->py->ts" | "py->ts->py";
  readonly features: readonly string[];
  readonly assets?: string;
  readonly agentsMd?: string;
  readonly commits: readonly Readonly<Record<string, string>>[];
  readonly files?: Readonly<Record<string, string>>;
  readonly steps: readonly ChainStep[];
}

export interface StepResult {
  readonly scenario: string;
  readonly direction: CrossScenario["direction"];
  readonly label: string;
  readonly engine: StepEngine;
  readonly crossedExit: number;
  readonly twinExit: number;
  readonly permissionDivergence: boolean;
  readonly secondOrderFalsePass: boolean;
  readonly wroteBeforeDefer: boolean;
  readonly diffs: readonly string[];
}

const ROOT = resolve(import.meta.dirname, "../../../..");
const CLI = join(ROOT, "engine/src/cli.ts");
const SKILL = join(ROOT, "skills/agent-orchestration");
const ORCH = join(SKILL, "scripts/orch.py");
const LEDGER_REL = "home/.config/agent-orchestration/ledger.jsonl";
const NOW = "2026-12-25T10:00:00Z";
const DEFAULT_ASSETS =
  "version: 1\nproviders:\n  codex:\n    type: codex\n    models: [gpt-6-2-sol]\n  claude:\n    type: claude\n    models: [claude-opus-5-5]\npreferences:\n  review:\n    max_rounds: 3\n";
const DEFAULT_AGENTS = "## Orchestration\n- Repo-name: demo\n";
const GH_SHIM = `#!${process.execPath}\nprocess.stderr.write("fake gh: network disabled\\n");\nprocess.exitCode = 1;\n`;

const normText = (text: string): string =>
  text
    .replaceAll(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/gu, "<TS>")
    .replaceAll(/\b[0-9a-f]{32}\b/gu, "<HEX32>")
    .replaceAll(/\/[^\s"'`]*ao-cross-chain-[^\s"'`]*/gu, "<WORK>")
    .replaceAll("\r\n", "\n");

function normRow(raw: string): string {
  const row = JSON.parse(raw) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(row).sort()) {
    const val = row[key];
    if (key === "ts" && typeof val === "string") out[key] = "<TS>";
    else if (typeof val === "string" && /^[0-9a-f]{32}$/u.test(val)) out[key] = "<HEX32>";
    else if (typeof val === "string" && val.includes("ao-cross-chain-")) out[key] = normText(val);
    else out[key] = val;
  }
  return JSON.stringify(out);
}

function buildSeed(scenario: CrossScenario, dir: string): ChainCtx {
  const seed = join(dir, "seed");
  const [home, work] = [join(seed, "home"), join(seed, "work")];
  const config = join(home, ".config/agent-orchestration");
  const state = join(home, ".local/state/agent-orchestration");
  for (const d of [config, state, work, join(work, "src")]) fs.mkdirSync(d, { recursive: true });
  const git = (args: string[]) => command("git", args, work, home);
  const cmt = ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-qm"];
  git(["init", "-q", "-b", "main"]);
  git(["remote", "add", "origin", "https://github.com/example/demo.git"]);
  fs.writeFileSync(join(work, "AGENTS.md"), scenario.agentsMd ?? DEFAULT_AGENTS);
  fs.writeFileSync(join(work, "src/app.ts"), "export const v = 0;\n");
  git(["add", "."]);
  git([...cmt, "base"]);
  const base = git(["rev-parse", "HEAD"]);
  git(["update-ref", "refs/remotes/origin/main", base]);
  git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  const heads = scenario.commits.map((patch, idx) => {
    for (const [rel, content] of Object.entries(patch)) {
      fs.mkdirSync(join(work, rel, ".."), { recursive: true });
      fs.writeFileSync(join(work, rel), content);
    }
    git(["add", "."]);
    git([...cmt, `c${idx + 1}`]);
    return git(["rev-parse", "HEAD"]);
  });
  fs.writeFileSync(join(config, "assets.yaml"), scenario.assets ?? DEFAULT_ASSETS);
  fs.writeFileSync(join(config, "ledger.jsonl"), "");
  for (const name of ["reviews", "write"]) {
    const lock = `${join(seed, LEDGER_REL)}.${name}.lock.sqlite`;
    fs.writeFileSync(lock, "", { mode: 0o600, flag: "wx" });
    holdingLockDb(lock, () => undefined);
  }
  for (const [rel, body] of Object.entries(scenario.files ?? {})) {
    fs.mkdirSync(join(seed, rel, ".."), { recursive: true });
    fs.writeFileSync(join(seed, rel), body);
  }
  return { base, heads, work, home, config };
}

function runOne(
  dir: string,
  side: string,
  ctx: ChainCtx,
  engine: StepEngine,
  argv: readonly string[],
) {
  const root = join(dir, side);
  const tmp = join(dir, `${side}-tmp`);
  const veto = engine === "ts" ? join(dir, `${side}-veto`) : undefined;
  fs.rmSync(join(tmp, "bridge"), { force: true });
  const env: Record<string, string> = {
    HOME: ctx.home,
    PATH: `${veto !== undefined ? `${veto}:` : ""}${dir}:${PATH}`,
    LANG: "C.UTF-8",
    AO_HOST_ID: "cross-chain",
    AO_LEDGER_INDEX: "0",
    AO_NO_DAEMON: "1",
    AO_PYTHON_CLI: join(dir, "bridge.py"),
    ...GIT_CONFIG,
    ...(engine === "ts"
      ? { AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0", AO_SKILL_DIR: SKILL }
      : { AO_ENGINE: "python", _AO_HANDED_OFF: "1" }),
  };
  const cmd =
    engine === "ts" ? [process.execPath, CLI, ...argv] : ["python3", "-IB", ORCH, ...argv];
  const binds = [
    [ctx.home, join(root, "home")] as const,
    [ctx.work, join(root, "work")] as const,
    ...(veto !== undefined ? PYTHON_PATHS.map((p) => [p, join(veto, "python3")] as const) : []),
  ];
  const before = snapshot(root);
  const ran = inBox(
    { root, tmp },
    binds,
    { cwd: ctx.work, env, command: cmd, words: [dir, ...argv] },
    30_000,
  );
  const after = snapshot(root);
  const ledgerPath = join(root, LEDGER_REL);
  const ledger = fs.existsSync(ledgerPath) ? fs.readFileSync(ledgerPath, "utf8") : "";
  const deferred =
    ran.exit !== 0 && /not ported to the engine|rerun with AO_ALLOW_PYTHON unset/u.test(ran.stderr);
  const changed = touched(before, after).filter((p) => !p.endsWith(".lock.sqlite"));
  return {
    ...ran,
    ledger,
    wroteBeforeDefer: isWriteGuardOutput(ran.stderr) || (deferred && changed.length > 0),
  };
}

function diffSteps(crossed: ReturnType<typeof runOne>, twin: ReturnType<typeof runOne>) {
  const diffs: string[] = [];
  const permissionDivergence = crossed.exit !== twin.exit;
  const secondOrderFalsePass = crossed.exit === 0 && twin.exit !== 0;
  if (permissionDivergence) diffs.push(`exit crossed=${crossed.exit} twin=${twin.exit}`);
  if (normText(crossed.stdout) !== normText(twin.stdout)) diffs.push("stdout differs");
  if (normText(crossed.stderr) !== normText(twin.stderr)) diffs.push("stderr differs");
  const cRows = crossed.ledger.split("\n").filter(Boolean).map(normRow);
  const tRows = twin.ledger.split("\n").filter(Boolean).map(normRow);
  if (cRows.length !== tRows.length)
    diffs.push(`ledger rows crossed=${cRows.length} twin=${tRows.length}`);
  else {
    const at = cRows.findIndex((row, i) => row !== tRows[i]);
    if (at >= 0) diffs.push(`ledger row ${at} differs`);
  }
  return { permissionDivergence, secondOrderFalsePass, diffs };
}

const headAt = (ctx: ChainCtx, idx: number): string => {
  const sha = ctx.heads[idx];
  if (sha === undefined) throw new Error(`missing commit head ${idx}`);
  return sha;
};

const kv = (flags: Record<string, string>) =>
  Object.entries(flags).flatMap(([k, v]) => [`--${k}`, v]);
const rr = (flags: Record<string, string>, extra: readonly string[] = []) => [
  "review-round",
  ...kv({
    ref: "pr-1",
    reviewer: "claude:claude-opus-5-5@high",
    implementer: "gpt-6-2-sol",
    evidence: "unit:passed",
    now: NOW,
    ...flags,
  }),
  ...extra,
];

export function buildScenarios(): CrossScenario[] {
  const reportText = "VERDICT: findings\nFINDINGS: security=1\nITEMS: F1:security:real\n";
  const adjJson = JSON.stringify({
    finding_id: "F1",
    original_class: "security",
    adjudicated_class: "accepted-risk",
    reason_code: "unreachable_guard",
    evidence_ref: "src/app.ts:1",
    note: "Input is validated at the boundary guard.",
  });
  const onceAgents =
    '## Orchestration\n- Repo-name: demo\n- Review-options: {"post_cap_fix_review": "once", "on_cap": "final-review", "max_rounds": 1}\n';
  const r1 = (c: ChainCtx) =>
    rr({
      "run-id": "r1",
      base: c.base,
      head: headAt(c, 0),
      risk: "high",
      result: "findings",
      "finding-class": "security=1",
    });
  const r1Rep = (c: ChainCtx) =>
    rr({
      "run-id": "r1",
      base: c.base,
      head: headAt(c, 0),
      risk: "high",
      "from-report": join(c.work, "r1.md"),
    });
  const r2 = (c: ChainCtx, extra: readonly string[] = []) =>
    rr(
      {
        "run-id": "r2",
        base: c.base,
        head: headAt(c, 1),
        "delta-from": headAt(c, 0),
        resolves: "r1",
        result: "clean",
      },
      extra,
    );
  const lc = (c: ChainCtx, i: number) => [
    "land-check",
    ...kv({
      ref: "pr-1",
      risk: "high",
      base: c.base,
      head: headAt(c, i),
      available: "claude:claude-opus-5-5,codex:gpt-6-2-sol",
      now: NOW,
    }),
  ];
  const cap = () => ["review-round", "--ref", "pr-1", "--cap", "--now", NOW];
  const commits = [
    { "src/app.ts": "export const v = 1;\n" },
    { "src/app.ts": "export const v = 2;\n" },
  ];
  const fCore = ["paths", "inherited-risk", "--delta-from", "--resolves"];
  const fAdj = ["paths", "inherited-risk", "--adjudicate", "--resolves"];
  const fCap = ["post_cap_fix_review=once", "C1/C2"];
  return [
    {
      name: "paths-risk-delta-resolves-dir1",
      direction: "ts->py->ts",
      features: fCore,
      commits,
      steps: [
        { label: "r1-findings", engine: "ts", argv: r1 },
        { label: "lc-hold", engine: "python", argv: (c) => lc(c, 0) },
        { label: "r2-delta-resolves", engine: "ts", argv: (c) => r2(c) },
        { label: "lc-after-clean", engine: "python", argv: (c) => lc(c, 1) },
      ],
    },
    {
      name: "adjudicate-dir1",
      direction: "ts->py->ts",
      features: fAdj,
      commits,
      files: { "work/r1.md": reportText },
      steps: [
        { label: "r1-from-report", engine: "ts", argv: r1Rep },
        { label: "lc-hold", engine: "python", argv: (c) => lc(c, 0) },
        { label: "r2-adjudicate", engine: "ts", argv: (c) => r2(c, ["--adjudicate", adjJson]) },
      ],
    },
    {
      name: "post-cap-once-c1-c2-dir1",
      direction: "ts->py->ts",
      features: fCap,
      agentsMd: onceAgents,
      commits,
      steps: [
        { label: "r1-cap", engine: "ts", argv: r1 },
        { label: "cap-c2", engine: "ts", argv: cap },
        { label: "lc-cap-hold", engine: "python", argv: (c) => lc(c, 0) },
      ],
    },
    {
      name: "paths-risk-delta-resolves-dir2",
      direction: "py->ts->py",
      features: fCore,
      commits,
      steps: [
        { label: "r1-findings", engine: "python", argv: r1 },
        { label: "r2-delta-resolves", engine: "ts", argv: (c) => r2(c) },
        { label: "lc-after-clean", engine: "python", argv: (c) => lc(c, 1) },
      ],
    },
    {
      name: "adjudicate-dir2",
      direction: "py->ts->py",
      features: fAdj,
      commits,
      files: { "work/r1.md": reportText },
      steps: [
        { label: "r1-from-report", engine: "python", argv: r1Rep },
        { label: "r2-adjudicate", engine: "ts", argv: (c) => r2(c, ["--adjudicate", adjJson]) },
        { label: "lc-after-adj", engine: "python", argv: (c) => lc(c, 1) },
      ],
    },
    {
      name: "post-cap-once-c1-c2-dir2",
      direction: "py->ts->py",
      features: fCap,
      agentsMd: onceAgents,
      commits,
      steps: [
        { label: "r1-cap", engine: "python", argv: r1 },
        { label: "cap-c2", engine: "ts", argv: cap },
        { label: "lc-cap-hold", engine: "python", argv: (c) => lc(c, 0) },
      ],
    },
  ];
}

export function runCrossChain(scenarios = buildScenarios()): StepResult[] {
  if (!bwrapWorks()) throw new Error(REFUSAL);
  const suite = fs.mkdtempSync(join(defaultScratchRoot(), "ao-cross-chain-"));
  try {
    const results: StepResult[] = [];
    for (const [idx, scenario] of scenarios.entries()) {
      const dir = join(suite, `s${idx}`);
      fs.mkdirSync(dir);
      const ctx = buildSeed(scenario, dir);
      fs.writeFileSync(join(dir, "gh"), GH_SHIM, { mode: 0o700 });
      fs.writeFileSync(join(dir, "bridge.py"), "import sys; sys.exit(97)\n");
      for (const side of ["crossed", "twin"]) {
        fs.cpSync(join(dir, "seed"), join(dir, side), { recursive: true });
        fs.mkdirSync(join(dir, `${side}-tmp`));
      }
      pythonVeto(join(dir, "crossed-veto"), join(dir, "crossed-tmp/bridge"));
      for (const step of scenario.steps) {
        const argv = step.argv(ctx);
        const crossed = runOne(dir, "crossed", ctx, step.engine, argv);
        const twin = runOne(dir, "twin", ctx, "python", argv);
        const cmp = diffSteps(crossed, twin);
        results.push({
          scenario: scenario.name,
          direction: scenario.direction,
          label: step.label,
          engine: step.engine,
          crossedExit: crossed.exit,
          twinExit: twin.exit,
          wroteBeforeDefer: crossed.wroteBeforeDefer,
          ...cmp,
        });
      }
    }
    return results;
  } finally {
    fs.rmSync(suite, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const rows = runCrossChain();
  for (const r of rows) {
    const fail = r.permissionDivergence || r.secondOrderFalsePass || r.wroteBeforeDefer;
    const status = fail ? "FAIL" : r.diffs.length > 0 ? "DIFF" : "PASS";
    process.stdout.write(
      `${status} ${r.scenario} [${r.direction}] ${r.label} (${r.engine}): crossed=${r.crossedExit} twin=${r.twinExit}${r.diffs.length > 0 ? ` | ${r.diffs.join(", ")}` : ""}\n`,
    );
  }
  if (
    rows.some(
      (r) =>
        r.permissionDivergence ||
        r.secondOrderFalsePass ||
        r.wroteBeforeDefer ||
        r.diffs.length > 0,
    )
  )
    process.exitCode = 1;
}
