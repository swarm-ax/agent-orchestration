// NP-1c-2: differential parity tests comparing TS review-round range-evidence against Python (AO_ENGINE=python).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
import { after, test } from "node:test";

import { refIdentity } from "../ledger/attempt.ts";
import { parseReviewRound } from "../shared/namespace.ts";
import { nodeRoundCapPorts, runReviewRound, type Row } from "./entry.ts";

const ROOT = realpathSync(new URL("../../../../", import.meta.url).pathname);
const ORCH = join(ROOT, "skills/agent-orchestration/scripts/orch.py");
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

const readRows = (path: string): Row[] =>
  !existsSync(path)
    ? []
    : readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => {
          const { idempotency_key: _k, ref_shadow: _s, ...rest } = JSON.parse(line) as Row;
          return rest;
        });

function makeRepo(name: string) {
  const cwd = join(TEMP, name);
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => {
    const res = spawnSync("git", args, { cwd, env: COMMIT_ENV, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  git("init", "-b", "main");
  writeFileSync(join(cwd, "AGENTS.md"), "## Orchestration\n- Repo-name: demo\n");
  writeFileSync(join(cwd, "app.ts"), "export const v = 1;\n");
  writeFileSync(join(cwd, "other.ts"), "export const o = 1;\n");
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "app.ts"), "export const v = 2;\n");
  git("add", ".");
  git("commit", "-m", "c1");
  const head1 = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "app.ts"), "export const v = 3;\n");
  git("add", ".");
  git("commit", "-m", "c2");
  const head2 = git("rev-parse", "HEAD");

  git("checkout", "-b", "empty-delta", head1);
  git("commit", "--allow-empty", "-m", "noop");
  const emptyHead = git("rev-parse", "HEAD");

  git("checkout", "-b", "side-branch", base);
  writeFileSync(join(cwd, "other.ts"), "export const o = 99;\n");
  git("add", "other.ts");
  git("commit", "-m", "side-commit");
  const sideSha = git("rev-parse", "HEAD");
  git("checkout", "-b", "merge-delta", head1);
  git("merge", "--no-ff", "-m", "merge-side", sideSha);
  const mergeSha = git("rev-parse", "HEAD");
  // Pre-delta merge followed by whitespace-only edit (rejected) vs substantive edit (accepted)
  writeFileSync(join(cwd, "app.ts"), "export const v = 2;   \n");
  git("add", "app.ts");
  git("commit", "-m", "ws-only");
  const wsOnlyHead = git("rev-parse", "HEAD");
  git("checkout", "-b", "subst-after-merge", mergeSha);
  writeFileSync(join(cwd, "app.ts"), "export const v = 42;\n");
  git("add", "app.ts");
  git("commit", "-m", "real-fix");
  const substHead = git("rev-parse", "HEAD");

  git("checkout", "-b", "main-move", base);
  writeFileSync(join(cwd, "other.ts"), "export const o = 2;\n");
  git("add", "other.ts");
  git("commit", "-m", "main-advance");
  const newBase = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "app.ts"), "export const v = 2;\n");
  git("add", "app.ts");
  git("commit", "-m", "c1-rebased");
  const rebasedHead = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "app.ts"), "export const v = 20;\n");
  git("add", "app.ts");
  git("commit", "-m", "c1-fix-after-rebase");
  const rebasedFix = git("rev-parse", "HEAD");

  return {
    cwd,
    base,
    head1,
    head2,
    emptyHead,
    mergeSha,
    wsOnlyHead,
    substHead,
    newBase,
    rebasedHead,
    rebasedFix,
  };
}

function makeSandbox(name: string, seedText: string) {
  const home = join(TEMP, `sb-${name}`, "home");
  const cfg = join(home, ".config/agent-orchestration");
  mkdirSync(cfg, { recursive: true });
  const [assets, ledger, catalog] = [
    join(cfg, "assets.yaml"),
    join(cfg, "ledger.jsonl"),
    join(cfg, "catalog.yaml"),
  ];
  writeFileSync(assets, "preferences:\n  review:\n    max_rounds: 3\n");
  writeFileSync(ledger, seedText);
  writeFileSync(catalog, TEST_CATALOG);
  const env: Record<string, string> = {
    ...BASE_ENV,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
  };
  return { home, assets, ledger, catalog, env };
}

const seed = (rows: readonly Row[]) => rows.map((r) => `${JSON.stringify(r)}\n`).join("");
const implRow = (ref: string, base: string, head: string): Row => ({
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
const revRow = (ref: string, runId: string, base: string, head: string, extra: Row = {}): Row => ({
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

function compareCase(label: string, cwd: string, seedText: string, argv: readonly string[]) {
  const [sbTs, sbPy] = [makeSandbox(`${label}-ts`, seedText), makeSandbox(`${label}-py`, seedText)];
  const tail = (sb: ReturnType<typeof makeSandbox>) => [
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
  const tsArgs = tail(sbTs);
  const parsed = parseReviewRound(["review-round", ...tsArgs], { cwd, home: sbTs.home });
  assert.equal(parsed.status, "ok", `${label}: ${JSON.stringify(parsed)}`);
  const out: string[] = [];
  const tsRc = runReviewRound(
    parsed.namespace,
    nodeRoundCapPorts(parsed.namespace, {
      env: { ...sbTs.env, AO_ALLOW_PYTHON: "0" },
      cwd,
      print: (l) => out.push(l),
    }),
  );
  const py = spawnSync("python3", ["-B", ORCH, "review-round", ...tail(sbPy)], {
    cwd,
    env: { ...sbPy.env, AO_ENGINE: "python" },
    encoding: "utf8",
  });
  const norm = (text: string, sb: ReturnType<typeof makeSandbox>) =>
    text.replaceAll(sb.ledger, "<L>").replaceAll(sb.catalog, "<C>").replaceAll(sb.assets, "<A>");
  const tsStdout = norm(out.map((l) => `${l}\n`).join(""), sbTs);
  const pyStdout = norm(py.stdout, sbPy);
  assert.deepEqual(
    [tsRc, tsStdout],
    [py.status ?? 1, pyStdout],
    `${label}: stdout/rc mismatch (stderr=${py.stderr})`,
  );
  assert.deepEqual(readRows(sbTs.ledger), readRows(sbPy.ledger), `${label}: ledger rows mismatch`);
}

void test("NP-1c-2 differential parity against AO_ENGINE=python across rebase-from and delta-from scenarios", () => {
  const r = makeRepo("parity");
  const ref = "feat-201";
  const finding = { result: "findings", finding_classes: { security: 1 } };
  const rebaseBase = (
    runId: string,
    base: string,
    head: string,
    old: string,
    extra: string[] = [],
  ) => [
    "--ref",
    ref,
    "--run-id",
    runId,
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
    `ev-${runId}`,
    ...extra,
  ];
  const deltaBase = (head: string, extra: string[]) => [
    "--ref",
    ref,
    "--run-id",
    "r2",
    "--result",
    "clean",
    "--base",
    r.base,
    "--head",
    head,
    "--evidence",
    "ev2",
    ...extra,
  ];

  compareCase(
    "rebase-clean",
    r.cwd,
    seed([
      implRow(ref, r.base, r.head1),
      revRow(ref, "r1", r.base, r.head1),
      implRow(ref, r.newBase, r.rebasedHead),
    ]),
    rebaseBase("r2", r.newBase, r.rebasedHead, `${r.base}..${r.head1}`),
  );
  compareCase(
    "rebase-delta-prefix",
    r.cwd,
    seed([
      implRow(ref, r.base, r.head1),
      revRow(ref, "r1", r.base, r.head1),
      implRow(ref, r.newBase, r.rebasedFix),
    ]),
    rebaseBase("r2", r.newBase, r.rebasedFix, `${r.base}..${r.head1}`, [
      "--delta-from",
      r.rebasedHead,
    ]),
  );
  compareCase(
    "rebase-resolves-rebased",
    r.cwd,
    seed([
      implRow(ref, r.base, r.head1),
      revRow(ref, "r1", r.base, r.head1, finding),
      implRow(ref, r.newBase, r.rebasedHead),
    ]),
    rebaseBase("r2", r.newBase, r.rebasedHead, `${r.base}..${r.head1}`, ["--resolves", "r1"]),
  );
  compareCase(
    "rebase-resolves-samebase",
    r.cwd,
    seed([
      implRow(ref, r.base, r.head1),
      revRow(ref, "r1", r.newBase, r.rebasedHead, finding),
      implRow(ref, r.newBase, r.rebasedHead),
    ]),
    rebaseBase("r2", r.newBase, r.rebasedHead, `${r.base}..${r.head1}`, ["--resolves", "r1"]),
  );
  compareCase(
    "rebase-dropped-commit",
    r.cwd,
    seed([
      implRow(ref, r.base, r.head2),
      revRow(ref, "r1", r.base, r.head2),
      implRow(ref, r.newBase, r.rebasedHead),
    ]),
    rebaseBase("r2", r.newBase, r.rebasedHead, `${r.base}..${r.head2}`),
  );
  compareCase(
    "rebase-unmatched-new",
    r.cwd,
    seed([
      implRow(ref, r.base, r.head1),
      revRow(ref, "r1", r.base, r.head1),
      implRow(ref, r.newBase, r.rebasedFix),
    ]),
    rebaseBase("r2", r.newBase, r.rebasedFix, `${r.base}..${r.head1}`),
  );
  compareCase(
    "rebase-missing-scope",
    r.cwd,
    seed([implRow(ref, r.base, r.head1), revRow(ref, "r1", r.base, r.head1)]),
    rebaseBase("r2", r.newBase, r.rebasedHead, `${r.base}..${r.head1}`),
  );
  compareCase(
    "delta-resolves-ok",
    r.cwd,
    seed([revRow(ref, "r1", r.base, r.head1, finding)]),
    deltaBase(r.head2, ["--delta-from", r.head1, "--resolves", "r1"]),
  );
  compareCase(
    "delta-resolves-empty",
    r.cwd,
    seed([revRow(ref, "r1", r.base, r.head1, finding)]),
    deltaBase(r.emptyHead, ["--delta-from", r.head1, "--resolves", "r1"]),
  );
  compareCase(
    "delta-resolves-unreviewed-merge",
    r.cwd,
    seed([revRow(ref, "r1", r.base, r.head1, finding)]),
    deltaBase(r.mergeSha, ["--delta-from", r.head1, "--resolves", "r1"]),
  );
  compareCase("delta-uncovered", r.cwd, "", deltaBase(r.head2, ["--delta-from", r.head1]));
  compareCase(
    "cross-range-outside",
    r.cwd,
    seed([revRow(ref, "r1", r.base, r.head1, finding)]),
    deltaBase(r.head2, ["--resolves", "r1"]),
  );
  compareCase(
    "cross-range-rebased-ok",
    r.cwd,
    seed([revRow(ref, "r1", r.base, r.head1, finding)]),
    [
      "--ref",
      ref,
      "--run-id",
      "r2",
      "--result",
      "clean",
      "--base",
      r.newBase,
      "--head",
      r.rebasedHead,
      "--resolves",
      "r1",
      "--evidence",
      "ev2",
    ],
  );
  compareCase(
    "pre-merge-ws-only-rejected",
    r.cwd,
    seed([revRow(ref, "r1", r.base, r.head1, finding), revRow(ref, "r-m", r.base, r.mergeSha)]),
    deltaBase(r.wsOnlyHead, ["--delta-from", r.mergeSha, "--resolves", "r1"]),
  );
  compareCase(
    "pre-merge-substantive-ok",
    r.cwd,
    seed([revRow(ref, "r1", r.base, r.head1, finding), revRow(ref, "r-m", r.base, r.mergeSha)]),
    deltaBase(r.substHead, ["--delta-from", r.mergeSha, "--resolves", "r1"]),
  );
});
