import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";

import {
  assertLinearizable,
  makeCutPointTempDir,
  mutateLedgerAppend,
  mutateLedgerRotate,
  mutatePlanAtomicRewrite,
  mutateSiblingBranch,
  mutateUnrelatedAssets,
  type CutPointOutcome,
  type CutPointReport,
  type SandboxSetup,
} from "./cut-points.ts";

export const PULL = "github.com/acme/orchard#7";
export const RUNG = "claude:claude-opus-5-5@high";
export const NOW = "2026-12-25T12:00:00+00:00";
const TEMPLATE_FILES = {
  "work/AGENTS.md": "## Orchestration\n\n- Repo-name: orchard\n- Land: squash merge\n",
  "home/assets.yaml":
    "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n",
  "home/plans/garden.md": [
    "# Garden\n\n## Current state\n\nOwner thread: owner-1\n",
    "| ID | Item | State | PR / issue | Needs owner | After | Updated |",
    "|---|---|---|---|---|---|---|",
    "| a1 | Seed | running | #12 | no | | |\n",
  ].join("\n"),
};
const FOLLOWUP = "followups:\n  - {kind: preferred-review, ref: task-7, needs: '!anthropic/T1'}\n";
const NOISE = '{"event":"usage","ts":"2026-12-25T10:30:00Z","repo":"grove","ref":"other"}';

export type Range = { readonly base: string; readonly head: string; readonly next: string };
export type GateState = Range & {
  readonly work: string;
  readonly home: string;
  readonly assets: string;
  readonly ledger: string;
  readonly env: Readonly<Record<string, string>>;
};

export const rowLine = (row: Readonly<Record<string, unknown>>): string =>
  `${JSON.stringify(row)}\n`;

export const roundRow = (range: Range, over: Readonly<Record<string, unknown>> = {}): string =>
  rowLine({
    event: "review-round",
    ts: "2026-12-25T10:00:00Z",
    repo: "orchard",
    ref: "task-7",
    base: range.base,
    head: range.head,
    result: "clean",
    dirty: false,
    run_id: "review-1",
    evidence: ["diff-ok"],
    ...over,
  });

function gateEnv(home: string): Record<string, string> {
  return {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
    AO_HOST_ID: "cut-host",
    AO_LEDGER_INDEX: "0",
    AO_NO_DAEMON: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    T3CODE_THREAD_ID: "cut-thread",
    LANG: "C.UTF-8",
  };
}

function buildTemplate(root: string): Range {
  for (const [name, text] of Object.entries(TEMPLATE_FILES)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  const work = join(root, "work");
  const identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
  const git = (...args: string[]): string => {
    const options = { cwd: work, env: gateEnv(join(root, "home")), encoding: "utf8" } as const;
    const done = spawnSync("git", [...identity, ...args], options);
    assert.equal(done.status, 0, done.stderr);
    return done.stdout.trim();
  };
  const commit = (file: string): string => {
    writeFileSync(join(work, file), `${file}\n`);
    git("add", ".");
    git("commit", "-qm", file);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main", "--template=");
  git("remote", "add", "origin", "https://github.com/acme/orchard.git");
  const base = commit("base.txt");
  git("update-ref", "refs/remotes/origin/main", base);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const head = commit("head.txt");
  const next = commit("next.txt");
  git("reset", "-q", "--hard", head);
  return { base, head, next };
}

export function gateSandboxes(): {
  readonly setup: (ledger?: (range: Range) => string) => SandboxSetup<GateState>;
  readonly cleanup: () => void;
} {
  const template = makeCutPointTempDir("ao-cut-gate-template-");
  const range = buildTemplate(template.root);
  const setup = (ledgerText?: (range: Range) => string) => () => {
    const box = makeCutPointTempDir("ao-cut-gate-");
    cpSync(template.root, box.root, { recursive: true });
    const home = join(box.root, "home");
    const paths = { work: join(box.root, "work"), assets: join(home, "assets.yaml") };
    const state = { ...range, ...paths, home, ledger: join(home, "ledger.jsonl") };
    if (ledgerText !== undefined) writeFileSync(state.ledger, ledgerText(range));
    return { root: box.root, state: { ...state, env: gateEnv(home) }, cleanup: box.cleanup };
  };
  return { setup, cleanup: template.cleanup };
}

export const LEDGER_CUTS = /^(?:readdirSync \/home|\w+ \/home\/ledger\.jsonl)$/u;
export const CONFIG_CUTS = /^\w+ \/work\/\.git\/config$/u;
export const HOME_CUTS = / \/home/u;
export const HEAD_CUTS = /^\w+ \/work\/\.git\/refs\/heads\/main$/u;
export const POLICY_CUTS = /^\w+ \/work\/AGENTS\.md$/u;
export const LEDGER_CHANGED = /^ledger (?:changed|layout changed)/u;
export const ASSETS_CUTS = /^\w+ \/home\/assets\.yaml$/u;

type Mutate = (state: GateState) => void;
export const m1Create: Mutate = ({ ledger }) => mutateLedgerAppend(ledger, NOISE);
export const m2Rotate: Mutate = ({ ledger }) =>
  mutateLedgerRotate(ledger, existsSync(ledger) ? readFileSync(ledger, "utf8") : NOISE, NOISE);
export const m3Plan: Mutate = ({ home }) =>
  mutatePlanAtomicRewrite(join(home, "plans", "other.md"), "# Other\n");
export const m4Sibling: Mutate = ({ work, base }) => mutateSiblingBranch(join(work, ".git"), base);
export const m5Assets: Mutate = ({ assets }) => mutateUnrelatedAssets(assets);
export const m6Followup: Mutate = ({ assets }) =>
  mutatePlanAtomicRewrite(assets, `${readFileSync(assets, "utf8")}${FOLLOWUP}`);
export const m6Finding: Mutate = (state) =>
  mutateLedgerAppend(
    state.ledger,
    roundRow(state, { result: "findings", findings: { correctness: 1 }, run_id: "review-2" }),
  );
export const m6Head: Mutate = ({ work, next }) =>
  mutatePlanAtomicRewrite(join(work, ".git", "refs", "heads", "main"), `${next}\n`);
export const m6Policy: Mutate = ({ work }) =>
  mutatePlanAtomicRewrite(
    join(work, "AGENTS.md"),
    `${TEMPLATE_FILES["work/AGENTS.md"]}- High risk: *.txt\n`,
  );

export const passed = (outcome: CutPointOutcome<Answer>): boolean =>
  outcome.ok && outcome.value.exitCode === 0;

type GateResult =
  | { readonly status: "handled"; readonly exitCode: number; readonly stdout: string }
  | { readonly status: "defer"; readonly reason: string }
  | { readonly kind: "handled"; readonly exitCode: number; readonly stdout: string }
  | { readonly kind: "defer"; readonly reason: string };
export type Answer = { readonly exitCode: number; readonly stdout: string };

export function settled({ home }: GateState, result: GateResult): Answer {
  if ("reason" in result) throw new Error(result.reason);
  return { exitCode: result.exitCode, stdout: result.stdout.replaceAll(dirname(home), "BOX") };
}

const ROTATION_DEFER = /^(?:ledger rotated while reading|review inputs changed)$/u;
export function assertRotationSafe(report: CutPointReport<Answer>): void {
  const settledRuns = report.runs.filter(
    ({ outcome }) => outcome.ok || !ROTATION_DEFER.test(outcome.message),
  );
  assert.ok(settledRuns.length > 0, "every rotation deferred");
  assertLinearizable({ ...report, runs: settledRuns });
}

export function assertHooksCovered(report: CutPointReport<unknown>, lock: boolean): void {
  const ops = new Set(report.cutPoints.map((cut) => cut.op));
  const wanted = ["spawnSync:before", "spawnSync:after"];
  if (lock) wanted.push("sqlite.exec:before", "sqlite.exec:after");
  for (const op of wanted) assert.ok(ops.has(op), `no ${op} cut point`);
}
