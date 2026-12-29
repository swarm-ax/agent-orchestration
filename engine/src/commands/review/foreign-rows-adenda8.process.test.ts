// Differential process tests for Adenda 8 §3 (all 8 blocks, synthetic values only) vs orch.py.
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { after, test } from "node:test";

import {
  ALIAS_CANON,
  makeRepo as makeFixtureRepo,
  NOW,
  pinUuid,
  runPython,
} from "./cra5a-fixtures.process.test.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";
import { LockMeter } from "./reviews-lock.ts";

type Row = Record<string, unknown>;
const TEMP = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-adenda8-")));
after(() => rmSync(TEMP, { recursive: true, force: true }));

const BASE_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  LC_ALL: "C.UTF-8",
};
const [OTHER_BASE, OTHER_HEAD] = ["1".repeat(40), "2".repeat(40)];
const TS = "2026-12-25T09:00:00+00:00";
const SELF = ["--self", "--run-id", "s1"] as const;
const A_REF = "github.com/org-a/app-one#1403";

let seq = 0;
function makeRepo(name: string, remote?: string, extraRemote?: readonly [string, string]) {
  const repo = makeFixtureRepo({ remote: remote ?? "https://github.com/org-a/app-one.git" });
  if (remote === undefined) repo.git("remote", "remove", "origin");
  if (extraRemote !== undefined) repo.git("remote", "add", extraRemote[0], extraRemote[1]);
  writeFileSync(join(repo.cwd, "AGENTS.md"), `## Orchestration\n- Repo-name: ${name}\n`);
  repo.git("add", "AGENTS.md");
  repo.git("commit", "-m", `declare ${name}`);
  const base = repo.git("rev-parse", "HEAD");
  writeFileSync(join(repo.cwd, "file.txt"), "head\n");
  repo.git("add", ".");
  repo.git("commit", "-m", "head");
  const head = repo.git("rev-parse", "HEAD");
  if (remote !== undefined) {
    repo.git("update-ref", "refs/remotes/origin/main", base);
    repo.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  }
  return { cwd: repo.cwd, base, head };
}

function makeBox(rows: readonly Row[], assetsText = "") {
  const dir = join(TEMP, `sb-${seq++}`);
  const home = join(dir, "home");
  const cfg = join(home, ".config/agent-orchestration");
  const [codexHome, claudeDir] = [join(home, ".codex"), join(home, ".claude")];
  for (const p of [cfg, codexHome, claudeDir]) mkdirSync(p, { recursive: true });
  const [assets, pyLedger, tsLedger] = ["assets.yaml", "py.jsonl", "ts.jsonl"].map((f) =>
    join(cfg, f),
  ) as [string, string, string];
  const content = rows.map((r) => JSON.stringify(r) + "\n").join("");
  writeFileSync(assets, assetsText);
  writeFileSync(pyLedger, content);
  writeFileSync(tsLedger, content);
  const env: Record<string, string> = {
    ...BASE_ENV,
    HOME: home,
    CODEX_HOME: codexHome,
    CLAUDE_CONFIG_DIR: claudeDir,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_HOST_ID: "host-a8",
    AO_LEDGER_INDEX: "0",
    AO_NO_DAEMON: "1",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  return { home, assets, pyLedger, tsLedger, content, env };
}

const normRows = (path: string): Row[] =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => {
      const { idempotency_key: _k, ...rest } = JSON.parse(l) as Row;
      return rest;
    });

const argvFor = (dir: string, ref: string, assets: string, ledger: string) => [
  "--ref",
  ref,
  ...SELF,
  "--repo-dir",
  dir,
  "--assets",
  assets,
  "--ledger",
  ledger,
  "--now",
  NOW,
];

function assertParity(
  dir: string,
  ref: string,
  rows: readonly Row[],
  opts: { assets?: string; advisory?: boolean } = {},
) {
  const sb = makeBox(rows, opts.assets);
  const py = runPython(dir, argvFor(dir, ref, sb.assets, sb.pyLedger), sb.env);
  assert.equal(py.rc, 0, py.stdout + py.stderr);
  const lockMeter = new LockMeter();
  const ts = runReviewRoundCommand(argvFor(dir, ref, sb.assets, sb.tsLedger), {
    cwd: dir,
    home: sb.home,
    env: { ...sb.env, AO_ALLOW_PYTHON: "0" },
    lockMeter,
  });
  assert.equal(ts.status, "handled", JSON.stringify({ ts, py }));
  assert.equal(ts.exitCode, py.rc);
  assert.ok(lockMeter.attempts > 0, `expected lock attempts > 0 on write`);
  const own = (s: string) => s.replaceAll(sb.pyLedger, "<L>").replaceAll(sb.tsLedger, "<L>");
  assert.equal(own(ts.stdout), own(py.stdout));
  assert.equal(ts.stderr, py.stderr);
  assert.deepEqual(normRows(sb.tsLedger), normRows(sb.pyLedger));
  const written = readFileSync(sb.tsLedger, "utf8").slice(sb.content.length);
  if (opts.advisory === true) {
    assert.ok(ts.stdout.includes("current=distinct shadow=unresolved"), ts.stdout);
    assert.ok(written.includes("ref_shadow"), written);
  } else if (opts.advisory === false) {
    assert.ok(!ts.stdout.includes("advisory:"), ts.stdout);
  }
}

function assertDefer(
  dir: string,
  ref: string,
  rows: readonly Row[],
  opts: { assets?: string; pyRc?: number } = {},
) {
  const sb = makeBox(rows, opts.assets);
  const py = runPython(dir, argvFor(dir, ref, sb.assets, sb.pyLedger), sb.env);
  if (opts.pyRc !== undefined) assert.equal(py.rc, opts.pyRc, py.stdout);
  const beforeFiles = readdirSync(dirname(sb.tsLedger));
  const lockMeter = new LockMeter();
  const ts = runReviewRoundCommand(argvFor(dir, ref, sb.assets, sb.tsLedger), {
    cwd: dir,
    home: sb.home,
    env: { ...sb.env, AO_ALLOW_PYTHON: "0" },
    lockMeter,
  });
  assert.deepEqual(
    ts,
    { status: "defer", reason: "cross-project ref requires Python admission" },
    `py=${py.rc} ts=${JSON.stringify(ts)}`,
  );
  assert.equal(readFileSync(sb.tsLedger, "utf8"), sb.content);
  assert.deepEqual(readdirSync(dirname(sb.tsLedger)), beforeFiles);
  assert.equal(lockMeter.attempts, 0);
}

const unv = (claim: string, itemKind = "unknown", item = "1403"): Row => ({
  version: 1,
  kind: "unverified",
  item_kind: itemKind,
  item_id: item,
  claim,
});
const prB = (item = "1403"): Row => ({
  version: 1,
  kind: "pr",
  authority: "github.com",
  repo_path: "org-b/app-two",
  item_id: item,
  proof: { fetch: "github.com/org-b/app-two" },
});
const row = (extra: Row): Row => ({ event: "select-receipt", repo: "app-two", ts: TS, ...extra });

const appOne = makeRepo("app-one", "https://github.com/org-a/app-one.git", [
  "upstream",
  "https://github.com/org-up/app-one.git",
]);
const noRemotes = makeRepo("app-one");

// 1. G1 + G3: clean-host-path#N with absent RI (sha=false and sha=true).
void test("Adenda 8 §3.1 G1+G3: clean-host-path#N absent RI parity and negatives", (t) => {
  pinUuid(t);
  const cleanHost = "github.com-org-b-app-two#1403";
  assertParity(appOne.cwd, A_REF, [row({ event: "self-review", ref: cleanHost })], {
    advisory: true,
  });
  assertParity(appOne.cwd, A_REF, [row({ ref: cleanHost })], { advisory: false });
  assertParity(
    appOne.cwd,
    A_REF,
    [row({ event: "self-review", ref: cleanHost, base: OTHER_BASE, head: OTHER_HEAD })],
    { advisory: true },
  );
  assertDefer(appOne.cwd, A_REF, [row({ ref: cleanHost, head: appOne.head })], { pyRc: 3 });
  assertDefer(appOne.cwd, A_REF, [row({ repo: "widget", ref: cleanHost })], { pyRc: 3 });
  assertDefer(appOne.cwd, A_REF, [row({ ref: cleanHost, linked_issues: [A_REF] })]);
  assertDefer(appOne.cwd, A_REF, [row({ ref: "#1403", base: OTHER_BASE, head: OTHER_HEAD })]);
});

// 2. G2(b) + G3(c): host/path#N with absent RI (sha=false and sha=true).
void test("Adenda 8 §3.2 G2(b)+G3(c): host/path#N absent RI parity and negatives", (t) => {
  pinUuid(t);
  for (const ref of ["github.com/org-b/app-two#1403", "gitlab.example/org-b/app-two#1403"]) {
    assertParity(
      appOne.cwd,
      A_REF,
      [row({ event: "implementation", ref, base: OTHER_BASE, head: OTHER_HEAD })],
      { advisory: false },
    );
  }
  assertDefer(appOne.cwd, A_REF, [row({ event: "review-round", ref: A_REF, head: OTHER_HEAD })], {
    pyRc: 3,
  });
  assertDefer(appOne.cwd, A_REF, [
    row({ event: "review-round", ref: "github.com/org-up/app-one#1403", head: OTHER_HEAD }),
  ]);
  assertDefer(
    appOne.cwd,
    A_REF,
    [row({ ref: "github.com/org-b/app-two#1403", head: appOne.head })],
    { pyRc: 3 },
  );
  for (const bad of [
    "https://github.com/org-a/app-one/pull/1403",
    "github.com/org-b/app-two#1403?x=1",
    "github.com/org-b/app-two#%31403",
    "user@github.com/org-b/app-two#1403",
  ]) {
    assertDefer(appOne.cwd, A_REF, [row({ ref: bad, head: OTHER_HEAD })]);
  }
});

// 3. G4a: unverified v1 (5 keys) with claim == row.repo (or alias of row.repo).
void test("Adenda 8 §3.3 G4a: unverified claim == row.repo parity and negatives", (t) => {
  pinUuid(t);
  const cleanHost = "github.com-org-b-app-two#1403";
  for (const kind of ["unknown", "pr", "issue"]) {
    assertParity(
      appOne.cwd,
      A_REF,
      [row({ event: "self-review", ref: cleanHost, ref_identity: unv("app-two", kind) })],
      { advisory: true },
    );
  }
  assertParity(
    appOne.cwd,
    A_REF,
    [row({ event: "select-floor", ref: cleanHost, ref_identity: unv("app-two", "unknown") })],
    { advisory: false },
  );
  assertParity(
    appOne.cwd,
    A_REF,
    [row({ event: "self-review", ref: "#1403", ref_identity: unv("old-b", "pr") })],
    {
      assets: ALIAS_CANON + "      old-b: app-two\n",
      advisory: true,
    },
  );
  assertDefer(appOne.cwd, A_REF, [row({ ref: cleanHost, ref_identity: unv("app-one") })]);
  assertDefer(appOne.cwd, A_REF, [row({ ref: cleanHost, ref_identity: unv("app-three") })]);
  assertDefer(appOne.cwd, A_REF, [row({ ref: cleanHost, ref_identity: unv("foo-pull-1") })]);
  assertDefer(appOne.cwd, A_REF, [row({ ref: "#9999", ref_identity: unv("app-two") })]);
  assertDefer(appOne.cwd, A_REF, [
    row({ ref: "a".repeat(59) + "#1403", ref_identity: unv("app-two") }),
  ]);
  assertDefer(
    appOne.cwd,
    A_REF,
    [row({ ref: cleanHost, ref_identity: unv("app-two"), head: appOne.head })],
    { pyRc: 3 },
  );
});

// 4. G4b: unverified v1 (5 keys) with qualified disjoint host/repo_path claim.
void test("Adenda 8 §3.4 G4b: unverified qualified disjoint host/repo_path parity and negatives", (t) => {
  pinUuid(t);
  const claim = "github.com/org-b/app-two";
  for (const ref of [
    "https:-github.com-org-b-app-two-pull-1403",
    "https:-github.com-org-b-app-two-pull-1403-files",
    "github.com-org-b-app-two#1403",
    "#1403",
  ]) {
    assertParity(appOne.cwd, A_REF, [
      row({ event: "complete", ref, ref_identity: unv(claim, "pr") }),
    ]);
  }
  for (const badClaim of [
    "github.com/org-a/app-one",
    "GitHub.com/Org-A/App-One",
    "github.com/org-up/app-one",
    "org-b/app-two",
  ]) {
    assertDefer(appOne.cwd, A_REF, [
      row({
        event: "complete",
        ref: "https:-github.com-org-b-app-two-pull-1403",
        ref_identity: unv(badClaim, "pr"),
      }),
    ]);
  }
  // req.ep === undefined && fetched().size === 0 must defer!
  assertDefer(noRemotes.cwd, "#1403", [
    row({
      event: "complete",
      ref: "https:-github.com-org-b-app-two-pull-1403",
      ref_identity: unv(claim, "pr"),
    }),
  ]);
  assertDefer(appOne.cwd, A_REF, [
    row({ ref: "https:-github.com-org-b-app-two-pull-9999", ref_identity: unv(claim, "pr") }),
  ]);
  assertDefer(appOne.cwd, A_REF, [
    row({ ref: "https:-" + "a".repeat(47) + "-pull-1403", ref_identity: unv(claim, "pr") }),
  ]);
  assertDefer(
    appOne.cwd,
    A_REF,
    [
      row({
        ref: "https:-github.com-org-b-app-two-pull-1403",
        ref_identity: unv(claim, "pr"),
        head: appOne.head,
      }),
    ],
    { pyRc: 3 },
  );
});

// 5. G4c: non-clean 3-char claim stays D.
void test("Adenda 8 §3.5 G4c: unverified non-clean 3-char claim stays deferred", () => {
  for (const badClaim of ["a/b", "x y"]) {
    assertDefer(appOne.cwd, A_REF, [row({ ref: "#1403", ref_identity: unv(badClaim) })]);
  }
});

// 6. G5: clean-url ^https?:- with absent RI (sha=false and sha=true).
void test("Adenda 8 §3.6 G5: clean-url absent RI parity and negatives", (t) => {
  pinUuid(t);
  const urlRef = "https:-github.com-org-b-app-two-pull-1403";
  assertParity(appOne.cwd, A_REF, [row({ ref: urlRef })], { advisory: false });
  assertParity(
    appOne.cwd,
    A_REF,
    [
      row({
        event: "review-round",
        ref: "HTTPS:-github.com-org-b-app-two-pull-1403",
        base: OTHER_BASE,
        head: OTHER_HEAD,
      }),
    ],
    { advisory: false },
  );
  assertDefer(appOne.cwd, A_REF, [row({ ref: urlRef, head: appOne.head })], { pyRc: 3 });
  assertDefer(
    appOne.cwd,
    A_REF,
    [row({ event: "review-round", ref: "https://github.com/org-a/app-one/pull/1403" })],
    { pyRc: 3 },
  );
  assertDefer(appOne.cwd, A_REF, [row({ ref: "https:-github.com/org-b-pull-1403" })]);
  assertDefer(appOne.cwd, A_REF, [row({ ref: "https:-github.com%20-org-b-pull-1403" })]);
  assertDefer(appOne.cwd, A_REF, [row({ ref: urlRef, approval: "yes" })]);
  assertDefer(appOne.cwd, A_REF, [row({ repo: "widget", ref: urlRef })], { pyRc: 3 });
});

// 7. G6: pr v1 proof={fetch} with cleanRef(repo_path+"#"+item_id) & literal repo_path#item_id.
void test("Adenda 8 §3.7 G6: pr repo_path shorthand parity and negatives", (t) => {
  pinUuid(t);
  for (const ref of ["org-b-app-two#1403", "Org-B-App-Two#1403", "org-b/app-two#1403"]) {
    assertParity(appOne.cwd, A_REF, [row({ ref, ref_identity: prB() })], { advisory: false });
  }
  assertDefer(appOne.cwd, A_REF, [row({ ref: A_REF, ref_identity: prB() })]);
  assertDefer(appOne.cwd, A_REF, [row({ ref: "org-other-app-two#1403", ref_identity: prB() })]);
  assertDefer(appOne.cwd, A_REF, [row({ ref: "org-b-app-two#9999", ref_identity: prB() })]);
  assertDefer(appOne.cwd, A_REF, [
    row({
      ref: "org-a-app-one#1403",
      ref_identity: {
        ...prB(),
        repo_path: "org-a/app-one",
        proof: { fetch: "github.com/org-a/app-one" },
      },
    }),
  ]);
  assertDefer(appOne.cwd, A_REF, [row({ ref: "org-b/app-two#%31403", ref_identity: prB() })]);
  assertDefer(appOne.cwd, A_REF, [row({ ref: "a".repeat(59) + "#1403", ref_identity: prB() })]);
});

// 8. CI regression cra5a-r2.process.test.ts:51 (owner/repo#N on !tied only).
void test("Adenda 8 §3.8: owner/repo#N absent RI passes on !tied and defers on sha=true", (t) => {
  pinUuid(t);
  assertParity(appOne.cwd, A_REF, [row({ event: "self-review", ref: "acme/other#1403" })], {
    advisory: true,
  });
  assertDefer(appOne.cwd, A_REF, [
    row({ event: "self-review", ref: "acme/other#1403", base: OTHER_BASE, head: OTHER_HEAD }),
  ]);
  assertDefer(appOne.cwd, A_REF, [row({ event: "self-review", ref: A_REF })], { pyRc: 3 });
});
