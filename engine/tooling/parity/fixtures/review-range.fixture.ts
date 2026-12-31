// NP-1c-2: differential parity tests comparing TS review-round range-evidence against Python (AO_ENGINE=python).
import assert from "node:assert/strict";
import type { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";

import { refIdentity } from "../../../src/commands/ledger/attempt.ts";
import type { Row } from "../../../src/commands/review/entry.ts";

export const ROOT = realpathSync(new URL("../../../../", import.meta.url).pathname);
export const ORCH = join(ROOT, "skills/agent-orchestration/scripts/orch.py");
const TEMP = realpathSync(mkdtempSync(join(tmpdir(), "ao-np1c2-diff-")));
after(() => rmSync(TEMP, { recursive: true, force: true }));

const BASE_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  LC_ALL: "C.UTF-8",
  AO_HOST_ID: "host-diff",
  AO_LEDGER_INDEX: "0",
  AO_NO_DAEMON: "1",
  PYTHONDONTWRITEBYTECODE: "1",
};
const COMMIT_ENV: Record<string, string> = {
  ...BASE_ENV,
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};
const TEST_CATALOG =
  "models:\n  - id: impl-a\n    family: fam-a\n  - id: rev-b\n    family: fam-b\n";

export const readRows = (path: string): Row[] =>
  !existsSync(path)
    ? []
    : readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => {
          const { idempotency_key: _k, ref_shadow: _s, ...rest } = JSON.parse(line) as Row;
          return rest;
        });

type Checkout = {
  readonly cwd: string;
  readonly base: string;
  readonly head1: string;
  readonly head2: string;
  readonly emptyHead: string;
  readonly mergeSha: string;
  readonly wsOnlyHead: string;
  readonly substHead: string;
  readonly bomHead: string;
  readonly newBase: string;
  readonly rebasedHead: string;
  readonly rebasedFix: string;
  readonly rebasedH2: string;
  readonly autoMerge: string;
  readonly mergedHead: string;
  readonly base2: string;
  readonly rebasedFromAm: string;
};

export function makeRepo(
  name: string,
  spawnGit: typeof spawnSync,
  policy?: true | "strict",
): Checkout {
  const cwd = join(TEMP, name);
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => {
    const res = spawnGit("git", args, {
      cwd,
      env: { ...COMMIT_ENV, HOME: TEMP },
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  const commitFile = (file: string, content: string, msg: string) => {
    writeFileSync(join(cwd, file), content);
    git("add", file);
    git("commit", "-m", msg);
    return git("rev-parse", "HEAD");
  };
  git("init", "-b", "main");
  writeFileSync(
    join(cwd, "AGENTS.md"),
    "## Orchestration\n- Repo-name: demo\n" +
      (policy === undefined
        ? ""
        : `- Review-options: ${JSON.stringify({ cross_family_high_risk: policy })}\n`),
  );
  writeFileSync(join(cwd, "app.ts"), "export const v = 1;\n");
  writeFileSync(join(cwd, "other.ts"), "export const o = 1;\n");
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  const head1 = commitFile("app.ts", "export const v = 2;\n", "c1");
  const head2 = commitFile("app.ts", "export const v = 3;\n", "c2");

  git("checkout", "-b", "empty-delta", head1);
  git("commit", "--allow-empty", "-m", "noop");
  const emptyHead = git("rev-parse", "HEAD");

  git("checkout", "-b", "side-branch", base);
  const sideSha = commitFile("other.ts", "export const o = 99;\n", "side-commit");
  git("checkout", "-b", "merge-delta", head1);
  git("merge", "--no-ff", "-m", "merge-side", sideSha);
  const mergeSha = git("rev-parse", "HEAD");
  // Pre-delta merge followed by whitespace-only edit (rejected) vs substantive edit (accepted)
  const wsOnlyHead = commitFile("app.ts", "export const v = 2;   \n", "ws-only");
  git("checkout", "-b", "subst-after-merge", mergeSha);
  const substHead = commitFile("app.ts", "export const v = 42;\n", "real-fix");
  git("checkout", "-b", "bom-after-merge", mergeSha);
  const bomHead = commitFile("app.ts", "\uFEFFexport const v = 2;\n", "bom-only");

  git("checkout", "-b", "main-move", base);
  const newBase = commitFile("other.ts", "export const o = 2;\n", "main-advance");
  const rebasedHead = commitFile("app.ts", "export const v = 2;\n", "c1-rebased");
  const rebasedFix = commitFile("app.ts", "export const v = 20;\n", "c1-fix-after-rebase");

  // Rebased pair for 2-commit range (base..head2 -> newBase..rebasedH2) for F1
  git("checkout", "-b", "rebased-h2", newBase);
  commitFile("app.ts", "export const v = 2;\n", "c1-r");
  const rebasedH2 = commitFile("app.ts", "export const v = 3;\n", "c2-r");

  // Automatic merge of newBase into head1 (am), then rebased onto base2 (F3)
  git("checkout", "-b", "auto-merge", head1);
  git("merge", "--no-edit", newBase);
  const autoMerge = git("rev-parse", "HEAD");
  git("checkout", "-b", "main-move-2", newBase);
  const base2 = commitFile("other.ts", "export const o = 3;\n", "main-advance-2");
  const rebasedFromAm = commitFile("app.ts", "export const v = 2;\n", "c1-rebased-2");

  git("checkout", "-b", "discovery-merge", head1);
  git("merge", "--no-ff", "-m", "merge target", newBase);
  const mergedHead = git("rev-parse", "HEAD");
  git("checkout", "main-move-2");

  return {
    cwd,
    base,
    head1,
    head2,
    emptyHead,
    mergeSha,
    wsOnlyHead,
    substHead,
    bomHead,
    newBase,
    rebasedHead,
    rebasedFix,
    rebasedH2,
    autoMerge,
    mergedHead,
    base2,
    rebasedFromAm,
  };
}

type Sandbox = {
  readonly home: string;
  readonly assets: string;
  readonly ledger: string;
  readonly catalog: string;
  readonly env: Record<string, string>;
};

export function makeSandbox(
  name: string,
  seedText: string,
  maxRounds = 3,
  catalogText: string = TEST_CATALOG,
): Sandbox {
  const home = join(TEMP, `sb-${name}`, "home");
  const cfg = join(home, ".config/agent-orchestration");
  mkdirSync(cfg, { recursive: true });
  const [assets, ledger, catalog] = [
    join(cfg, "assets.yaml"),
    join(cfg, "ledger.jsonl"),
    join(cfg, "catalog.yaml"),
  ];
  writeFileSync(assets, `preferences:\n  review:\n    max_rounds: ${maxRounds}\n`);
  writeFileSync(ledger, seedText);
  writeFileSync(catalog, catalogText);
  const env: Record<string, string> = {
    ...BASE_ENV,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
  };
  return { home, assets, ledger, catalog, env };
}

export const seed = (rows: readonly Row[]): string =>
  rows.map((r) => `${JSON.stringify(r)}\n`).join("");
export const implRow = (ref: string, base: string, head: string): Row => ({
  event: "implementation",
  repo: "demo",
  ref,
  base,
  head,
  role: "implementer",
  provider: "p1",
  model: "impl-a",
  effort: "high",
  family: "fam-a",
  ts: "2026-12-25T09:00:00+00:00",
  ref_identity: refIdentity("demo", ref),
});
export const revRow = (
  ref: string,
  runId: string,
  base: string,
  head: string,
  extra: Row = {},
): Row => ({
  event: "review-round",
  repo: "demo",
  ref,
  run_id: runId,
  role: "reviewer",
  provider: "p2",
  model: "rev-b",
  effort: "high",
  family: "fam-b",
  implementer: "impl-a",
  author_family: "fam-a",
  relation: "cross-family",
  result: "clean",
  base,
  head,
  dirty: false,
  evidence: ["ev0"],
  ts: "2026-12-25T09:05:00+00:00",
  ref_identity: refIdentity("demo", ref),
  ...extra,
});

export const tailArgs = (
  cwd: string,
  sb: ReturnType<typeof makeSandbox>,
  argv: readonly string[],
): string[] => [
  ...argv,
  "--repo-dir",
  cwd,
  "--ledger",
  sb.ledger,
  "--catalog",
  sb.catalog,
  "--now",
  "2026-12-25T10:00:00Z",
];

export const pairs = (...kv: readonly [string, string][]): string[] => kv.flat();
export const rebaseArgv = (
  ref: string,
  runId: string,
  base: string,
  head: string,
  old: string,
  extra: string[] = [],
): string[] =>
  pairs(
    ["--ref", ref],
    ["--run-id", runId],
    ["--result", "clean"],
    ["--base", base],
    ["--head", head],
    ["--rebase-from", old],
    ["--implementer", "impl-a"],
    ["--reviewer", "p2:rev-b@high"],
    ["--evidence", `ev-${runId}`],
  ).concat(extra);
