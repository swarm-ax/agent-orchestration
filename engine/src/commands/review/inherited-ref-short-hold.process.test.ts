// Differential tests (Python `orch.py` vs native TS `AO_ALLOW_PYTHON=0`) for #3391 effective
// written identity on same-run_id amendments (ord=2187) and strict repo matching in `startedShort`.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";

import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";
import { reviewShortRefHold } from "./review-short-ref.ts";
import { shortRef, startedShort } from "./short-ref.ts";

type Obj = Record<string, unknown>;
type Commits = { readonly base: string; readonly h1: string; readonly h2: string };
type Side = {
  dir: string;
  work: string;
  assets: string;
  ledger: string;
  env: Record<string, string>;
};

const ROOT = resolve(import.meta.dirname, "../../../..");
const ORCH = join(ROOT, "skills/agent-orchestration/scripts/orch.py");
const NOW = "2026-12-26T10:00:00Z";
const REF = "acme-widget#42";
const CANON = "github.com/acme/widget#42";
const REV_ARGS = [
  "--reviewer",
  "claude:claude-opus-5-5@high",
  "--implementer",
  "codex:gpt-6-2-sol@high",
];
const ASSETS = [
  "version: 1",
  "providers:",
  "  codex: { type: codex, models: [gpt-6-2-sol] }",
  "  claude: { type: claude, models: [claude-opus-5-5] }",
  "preferences:",
  "  review: { max_rounds: 3 }",
].join("\n");

const prId = (repoPath = "acme/widget", itemId = "42"): Obj => ({
  version: 1,
  kind: "pr",
  authority: "github.com",
  repo_path: repoPath,
  item_id: itemId,
  proof: { fetch: `github.com/${repoPath}` },
});
const unvId = (claim: string, itemId = "42"): Obj => ({
  version: 1,
  kind: "unverified",
  item_kind: "unknown",
  item_id: itemId,
  claim,
});
const localId = (namespace: string, local: string): Obj => ({
  version: 1,
  kind: "local",
  namespace,
  local_id: local,
});

const makeEnv = (home: string): Record<string, string> => ({
  HOME: home,
  CODEX_HOME: join(home, ".codex"),
  CLAUDE_CONFIG_DIR: join(home, ".claude"),
  PATH: process.env.PATH ?? "",
  LANG: "C.UTF-8",
  AO_HOST_ID: "inherited-ref-hold-test",
  AO_LEDGER_INDEX: "0",
  AO_NO_DAEMON: "1",
  AO_OFFLINE: "1",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
});

const priorRound = (c: Commits, extra: Obj = {}): Obj => ({
  event: "review-round",
  role: "reviewer",
  repo: "widget",
  ref: REF,
  run_id: "r1",
  result: "clean",
  dirty: false,
  base: c.base,
  head: c.h1,
  evidence: ["ev"],
  ts: "2026-12-26T09:00:00Z",
  ...extra,
});

const roundArgs = (
  ref: string,
  runId: string,
  result: string,
  base: string,
  head: string,
  extra: readonly string[] = [],
) => [
  "--ref",
  ref,
  "--run-id",
  runId,
  "--result",
  result,
  "--base",
  base,
  "--head",
  head,
  "--evidence",
  "ev",
  ...extra,
];

const parseRows = (file: string): Obj[] =>
  readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => {
      const { idempotency_key: _k, ...rest } = JSON.parse(l) as Obj;
      return rest;
    });

function withFixture(
  rowsFn: (c: Commits) => readonly Obj[],
  extraRemotes: readonly (readonly [string, string])[],
  run: (fx: { commits: Commits; seedText: string; copy: (name: string) => Side }) => void,
) {
  const root = mkdtempSync(join(tmpdir(), "ao-inh-ref-"));
  try {
    const [seedDir, home, work] = [
      join(root, "seed"),
      join(root, "seed/home"),
      join(root, "seed/work"),
    ];
    const cfg = join(home, ".config/agent-orchestration");
    mkdirSync(cfg, { recursive: true });
    mkdirSync(join(work, "src"), { recursive: true });
    const env = makeEnv(home);
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: work, env, encoding: "utf8" }).trim();
    const cmt = ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-qm"];
    git("init", "-q", "-b", "main");
    git("remote", "add", "origin", "https://github.com/acme/widget.git");
    for (const [name, url] of extraRemotes) git("remote", "add", name, url);
    writeFileSync(join(work, "AGENTS.md"), "## Orchestration\n- Repo-name: widget\n");
    writeFileSync(join(work, "src/app.ts"), "export const v = 0;\n");
    git("add", ".");
    git(...cmt, "base");
    const base = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/main", base);
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    writeFileSync(join(work, "src/app.ts"), "export const v = 1;\n");
    git("add", ".");
    git(...cmt, "c1");
    const h1 = git("rev-parse", "HEAD");
    writeFileSync(join(work, "src/app.ts"), "export const v = 2;\n");
    git("add", ".");
    git(...cmt, "c2");
    const h2 = git("rev-parse", "HEAD");
    writeFileSync(join(cfg, "assets.yaml"), `${ASSETS}\n`);
    const commits = { base, h1, h2 };
    const seedText = rowsFn(commits)
      .map((r) => `${JSON.stringify(r)}\n`)
      .join("");
    writeFileSync(join(cfg, "ledger.jsonl"), seedText);
    const copy = (name: string): Side => {
      const dir = join(root, name);
      cpSync(seedDir, dir, { recursive: true });
      const [h, w] = [join(dir, "home"), join(dir, "work")];
      const c = join(h, ".config/agent-orchestration");
      return {
        dir,
        work: w,
        assets: join(c, "assets.yaml"),
        ledger: join(c, "ledger.jsonl"),
        env: makeEnv(h),
      };
    };
    run({ commits, seedText, copy });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const fullArgv = (side: Side, args: readonly string[]) => [
  ...args,
  "--repo-dir",
  side.work,
  "--assets",
  side.assets,
  "--ledger",
  side.ledger,
  "--now",
  NOW,
];

function runPy(side: Side, argv: readonly string[]) {
  const res = spawnSync("python3", ["-IB", ORCH, "review-round", ...argv], {
    cwd: side.work,
    env: { ...side.env, _AO_HANDED_OFF: "1" },
    encoding: "utf8",
  });
  return { rc: res.status ?? 1, stdout: res.stdout, stderr: res.stderr };
}

function assertParityRc0(
  label: string,
  rowsFn: (c: Commits) => readonly Obj[],
  argsFn: (c: Commits) => readonly string[],
  checkRow?: (row: Obj) => void,
) {
  withFixture(rowsFn, [], ({ commits, copy }) => {
    const [pySide, tsSide] = [copy("py"), copy("ts")];
    const [pyArgv, tsArgv] = [fullArgv(pySide, argsFn(commits)), fullArgv(tsSide, argsFn(commits))];
    const py = runPy(pySide, pyArgv);
    const ts = runReviewRoundCommand(tsArgv, {
      cwd: tsSide.work,
      env: { ...tsSide.env, AO_ALLOW_PYTHON: "0" },
    });
    assert.deepEqual([py.rc, py.stderr], [0, ""], `${label} py: ${py.stdout}`);
    assert.equal(ts.status, "handled", `${label} ts: ${JSON.stringify(ts)}`);
    assert.deepEqual([ts.exitCode, ts.stderr], [0, ""], `${label} ts: ${ts.stdout}`);
    assert.equal(
      ts.stdout.replaceAll(tsSide.dir, "<D>"),
      py.stdout.replaceAll(pySide.dir, "<D>"),
      `${label} stdout`,
    );
    const [pyRows, tsRows] = [parseRows(pySide.ledger), parseRows(tsSide.ledger)];
    assert.deepEqual(tsRows, pyRows, `${label} rows`);
    const last = tsRows.filter((r) => r.event === "review-round").at(-1);
    assert.ok(last !== undefined, label);
    checkRow?.(last);
  });
}

const expectedHoldBody = (
  reqRef: string,
  tsArgv: readonly string[],
  choices: readonly string[],
): string => {
  const tail = tsArgv.slice(2).map(shellQuote).join(" ");
  const runs = choices
    .map((full) => `run orch.py review-round --ref ${shellQuote(full)} ${tail}`)
    .join(" or ");
  return (
    `hold review-round; ${shellQuote(reqRef)} names no verified repository, so no later command could match its review rows; ` +
    `nothing was written; use ${choices.join(" or ")} in select, dispatch-check and land-check too; ${runs}`
  );
};

function assertD3391Hold(
  label: string,
  rowsFn: (c: Commits) => readonly Obj[],
  argsFn: (c: Commits) => readonly string[],
  choices: readonly string[],
  extraRemotes: readonly (readonly [string, string])[] = [],
  reqRef = REF,
) {
  withFixture(rowsFn, extraRemotes, ({ commits, seedText, copy }) => {
    const [pySide, tsSide] = [copy("py"), copy("ts")];
    const [pyArgv, tsArgv] = [fullArgv(pySide, argsFn(commits)), fullArgv(tsSide, argsFn(commits))];
    const py = runPy(pySide, pyArgv);
    assert.deepEqual([py.rc, py.stderr], [0, ""], `${label} py: ${py.stdout}`);
    assert.equal(
      (parseRows(pySide.ledger).at(-1)?.ref_identity as Obj | undefined)?.kind,
      "unverified",
    );

    const ledgerDir = dirname(tsSide.ledger);
    const beforeFiles = readdirSync(ledgerDir).sort();
    const ts = runReviewRoundCommand(tsArgv, {
      cwd: tsSide.work,
      env: { ...tsSide.env, AO_ALLOW_PYTHON: "0" },
    });
    const expectedHold = `action: ${expectedHoldBody(reqRef, tsArgv, choices)}\n`;
    assert.equal(ts.status, "handled", `${label} ts: ${JSON.stringify(ts)}`);
    assert.deepEqual([ts.exitCode, ts.stderr, ts.stdout], [3, "", expectedHold], label);
    assert.equal(readFileSync(tsSide.ledger, "utf8"), seedText, `${label} zero ledger writes`);
    assert.deepEqual(readdirSync(ledgerDir).sort(), beforeFiles, `${label} zero extra files`);
  });
}

void test("Case 1 (ord=2187): same-run_id amendment of verified pr inherits pr + proof.fetch at rc=0", () => {
  // 1a: adding --reviewer / --implementer (exact ord=2187 shape)
  assertParityRc0(
    "1a reviewer+implementer",
    (c) => [priorRound(c, { ref_identity: prId() })],
    (c) => roundArgs(REF, "r1", "clean", c.base, c.h1, REV_ARGS),
    (last) => assert.deepEqual(last.ref_identity, prId()),
  );
  // 1b: adding --resolves to an existing verified pr round
  assertParityRc0(
    "1b resolves",
    (c) => [
      priorRound(c, {
        run_id: "r0",
        result: "findings",
        finding_classes: { security: 1 },
        ref_identity: prId(),
      }),
      priorRound(c, {
        run_id: "r1",
        result: "clean",
        head: c.h2,
        delta_from: c.h1,
        ref_identity: prId(),
      }),
    ],
    (c) => roundArgs(REF, "r1", "clean", c.base, c.h2, ["--delta-from", c.h1, "--resolves", "r0"]),
    (last) => {
      assert.deepEqual(last.ref_identity, prId());
      assert.deepEqual(last.resolves, ["r0"]);
    },
  );
  // 1c: adding --finding-class to an existing unclassified verified pr findings round
  assertParityRc0(
    "1c finding-class",
    (c) => [priorRound(c, { result: "findings", finding_classes: null, ref_identity: prId() })],
    (c) => roundArgs(REF, "r1", "findings", c.base, c.h1, ["--finding-class", "other=1"]),
    (last) => {
      assert.deepEqual(last.ref_identity, prId());
      assert.deepEqual(last.finding_classes, { other: 1 });
    },
  );
});

void test("Case 2: same-run_id amendment of previous local (without external=unverified) inherits local at rc=0", () => {
  const prevLocal = localId("widget", REF);
  assertParityRc0(
    "2 local amendment",
    (c) => [priorRound(c, { ref_identity: prevLocal })],
    (c) => roundArgs(REF, "r1", "clean", c.base, c.h1, REV_ARGS),
    (last) => assert.deepEqual(last.ref_identity, prevLocal),
  );
});

void test("Case 3: new round (different run_id) with slug-hyphen#N after prior pr rows holds under D-3391", () => {
  assertD3391Hold(
    "3 new round after pr",
    (c) => [priorRound(c, { run_id: "r1", ref_identity: prId() })],
    (c) => roundArgs(REF, "r2", "clean", c.base, c.h2),
    [CANON],
  );
});

void test("Case 4: mixed history (pr + unverified in same repo) + new round runs at rc=0 (startedShort=true)", () => {
  assertParityRc0(
    "4 mixed pr+unverified",
    (c) => [
      priorRound(c, { run_id: "r0", ref_identity: prId() }),
      priorRound(c, { run_id: "r1", ref_identity: unvId("acme-widget") }),
    ],
    (c) => roundArgs(REF, "r2", "clean", c.base, c.h2),
    (last) => assert.equal((last.ref_identity as Obj).kind, "unverified"),
  );
});

void test("Case 5: same-run_id amendment of previous unverified runs at rc=0", () => {
  const prevUnv = unvId("acme-widget");
  assertParityRc0(
    "5 unverified amendment",
    (c) => [priorRound(c, { ref_identity: prevUnv })],
    (c) => roundArgs(REF, "r1", "clean", c.base, c.h1, REV_ARGS),
    (last) => assert.deepEqual(last.ref_identity, prevUnv),
  );
});

void test("Case 6: unverified row in Repo B and row with missing repo do not unlock Repo A", () => {
  const baseForeign: Obj = {
    event: "review-round",
    role: "reviewer",
    run_id: "r0",
    result: "clean",
    ts: "2026-12-26T09:00:00Z",
  };
  // 6a: end-to-end foreign Repo B unverified row (disjoint G4a claim) -> Repo A still holds rc=3 with 0 writes.
  assertD3391Hold(
    "6a foreign Repo B unverified (#42)",
    () => [
      {
        ...baseForeign,
        repo: "other-proj",
        ref: "github.com-other-org-other-proj#42",
        ref_identity: unvId("other-proj", "42"),
      },
    ],
    (c) => roundArgs("#42", "r2", "clean", c.base, c.h2),
    [CANON],
    [],
    "#42",
  );
  // 6b: foreign Repo B slug and rows with missing / non-string `repo` never unlock `startedShort` / `reviewShortRefHold`.
  for (const [label, seedRow, deferReason] of [
    [
      "foreign Repo B slug",
      { ...baseForeign, repo: "other-proj", ref: REF, ref_identity: unvId("acme-widget") },
      "cross-project ref requires Python admission",
    ],
    [
      "missing repo field",
      { ...baseForeign, ref: REF, ref_identity: unvId("acme-widget") },
      "local ref collision",
    ],
    [
      "non-string repo (null)",
      { ...baseForeign, repo: null, ref: "#42", ref_identity: unvId("") },
      "mixed review ref spellings",
    ],
  ] as const) {
    withFixture(
      () => [seedRow],
      [],
      ({ commits, seedText, copy }) => {
        const side = copy("ts");
        const where = { cwd: side.work, env: side.env };
        const sr = shortRef(REF, where, "", true);
        assert.ok(sr !== undefined, label);
        assert.equal(
          startedShort(sr, { where, repo: "", assets: side.assets, ledger: side.ledger }),
          false,
          `${label}: startedShort must stay false`,
        );
        const argv = fullArgv(side, roundArgs(REF, "r2", "clean", commits.base, commits.h2));
        const ledgerDir = dirname(side.ledger);
        const beforeFiles = readdirSync(ledgerDir).sort();
        const hold = reviewShortRefHold(argv, {
          cwd: side.work,
          root: side.work,
          env: side.env,
          home: dirname(dirname(dirname(side.assets))),
          repo: "",
          hasRepoDir: true,
          assetsArg: side.assets,
          ledgerArg: side.ledger,
        });
        assert.equal(hold, expectedHoldBody(REF, argv, [CANON]), `${label}: exact D-3391 hold`);
        // On main, `admitRound` defers these cross-project / missing-repo rows before `reviewShortRefHold`; assert exact defer + zero writes.
        const ts = runReviewRoundCommand(argv, {
          cwd: side.work,
          env: { ...side.env, AO_ALLOW_PYTHON: "0" },
        });
        assert.deepEqual(ts, { status: "defer", reason: deferReason }, label);
        assert.equal(readFileSync(side.ledger, "utf8"), seedText, `${label}: zero ledger writes`);
        assert.deepEqual(readdirSync(ledgerDir).sort(), beforeFiles, `${label}: zero extra files`);
      },
    );
  }
});

void test("Case 7: checkout with two matching remotes names both full refs in D-3391 hold", () => {
  assertD3391Hold(
    "7 two remotes",
    () => [],
    (c) => roundArgs(REF, "r1", "clean", c.base, c.h1),
    [CANON, "github.com/mirror/acme-widget#42"],
    [["upstream", "https://github.com/mirror/acme-widget.git"]],
  );
});
