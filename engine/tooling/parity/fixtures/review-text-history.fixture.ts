import assert from "node:assert/strict";
import type { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after } from "node:test";

import { refIdentity } from "../../../src/commands/ledger/attempt.ts";
import type { Row } from "../../../src/commands/review/entry.ts";
import { hermeticGitEnv, initHermeticGit } from "../../git-hermetic.fixture.ts";

export const ROOT = realpathSync(new URL("../../../../", import.meta.url).pathname);
export const ORCH = join(ROOT, "skills/agent-orchestration/scripts/orch.py");
export const TEMP = realpathSync(mkdtempSync(join(tmpdir(), "ao-r3-old-hist-")));
after(() => rmSync(TEMP, { recursive: true, force: true }));

const BASE_ENV: Record<string, string> = {
  HOME: TEMP,
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  LC_ALL: "C.UTF-8",
  AO_HOST_ID: "host-r3",
  AO_LEDGER_INDEX: "0",
  AO_NO_DAEMON: "1",
  PYTHONDONTWRITEBYTECODE: "1",
};
export const COMMIT_ENV: Record<string, string> = {
  ...BASE_ENV,
  GIT_AUTHOR_DATE: "2026-12-25T08:00:00Z",
  GIT_COMMITTER_DATE: "2026-12-25T08:00:00Z",
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};
const TEST_CATALOG =
  "models:\n  - id: impl-a\n    family: fam-a\n  - id: rev-b\n    family: fam-b\n";

export const seed = (rows: readonly Row[]): string =>
  rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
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
  cwd: string;
  base: string;
  head1: string;
  head2: string;
  newBase: string;
  rebased1: string;
  rebased2: string;
  oldNotes: readonly string[];
  git: (...args: string[]) => string;
};

export function makeRepo(
  spawnGit: typeof spawnSync,
  name: string,
  reviewOptions?: string,
  notes: readonly string[] = ["# docs only\n"],
  noteFile = "notes.md",
): Checkout {
  const cwd = join(TEMP, name);
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => {
    const res = spawnGit("git", args, { cwd, env: hermeticGitEnv(COMMIT_ENV), encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  const commit = (file: string, content: string, msg: string) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), content);
    git("add", file);
    git("commit", "-m", msg);
    return git("rev-parse", "HEAD");
  };
  initHermeticGit(cwd, { args: ["-b", "main"], env: COMMIT_ENV });
  const extra = reviewOptions === undefined ? "" : `- Review-options: ${reviewOptions}\n`;
  writeFileSync(join(cwd, "AGENTS.md"), `## Orchestration\n- Repo-name: demo\n${extra}`);
  writeFileSync(join(cwd, "app.ts"), "export const v = 1;\n");
  writeFileSync(join(cwd, "other.ts"), "export const o = 1;\n");
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  const head1 = commit("app.ts", "export const v = 2;\n", "c1");
  const oldNotes = notes.map((content, index) => commit(noteFile, content, `notes-${index}`));
  const head2 = git("rev-parse", "HEAD");
  git("checkout", "-b", "main-move", base);
  const newBase = commit("other.ts", "export const o = 2;\n", "main-advance");
  const rebased1 = commit("app.ts", "export const v = 2;\n", "c1-rebased");
  notes.forEach((content, index) => commit(noteFile, content, `notes-r-${index}`));
  const rebased2 = git("rev-parse", "HEAD");
  return { cwd, base, head1, head2, newBase, rebased1, rebased2, oldNotes, git };
}

type Sandbox = {
  home: string;
  cfg: string;
  assets: string;
  ledger: string;
  catalog: string;
  env: Record<string, string>;
};

export function makeSandbox(name: string, seedText: string): Sandbox {
  const home = join(TEMP, `sb-${name}`, "home");
  const cfg = join(home, ".config/agent-orchestration");
  mkdirSync(cfg, { recursive: true });
  const [assets, ledger, catalog] = [
    join(cfg, "assets.yaml"),
    join(cfg, "ledger.jsonl"),
    join(cfg, "catalog.yaml"),
  ];
  writeFileSync(assets, "providers: []\npreferences:\n  review:\n    max_rounds: 10\n");
  writeFileSync(catalog, TEST_CATALOG);
  writeFileSync(ledger, seedText);
  return {
    home,
    cfg,
    assets,
    ledger,
    catalog,
    env: { ...BASE_ENV, HOME: home, AO_ASSETS: assets },
  };
}

export const implRow = (ref: string, base: string, head: string): Row => ({
  event: "implementation",
  repo: "demo",
  ref,
  run_id: "impl-1",
  role: "implementer",
  provider: "p1",
  model: "impl-a",
  effort: "high",
  family: "fam-a",
  base,
  head,
  dirty: false,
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

export const rebaseArgs = (ref: string, base: string, head: string, old: string): string[] => [
  "--ref",
  ref,
  "--run-id",
  "rx",
  "--result",
  "clean",
  "--base",
  base,
  "--head",
  head,
  "--rebase-from",
  old,
  "--implementer",
  "impl-a",
  "--reviewer",
  "p2:rev-b@high",
  "--evidence",
  "evx",
];

export function snapshot(root: string): readonly (readonly [string, number, string | null])[] {
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .sort()
    .map((entry) => {
      const path = join(root, entry);
      const stat = lstatSync(path);
      return [entry, stat.mode, stat.isFile() ? readFileSync(path).toString("base64") : null];
    });
}
