// Differential process tests for Adenda 6 (all 7 families, synthetic values only) against orch.py.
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

import { stands } from "../../slice-router/keyed-stands.ts";
import {
  ALIAS_CANON,
  makeRepo as makeFixtureRepo,
  NOW,
  pinUuid,
  runPython,
} from "./cra5a-fixtures.process.test.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";
import { LockMeter } from "./reviews-lock.ts";
import { admitRound } from "./round-admission.ts";
import { asPyRow, rowDigest } from "./round-scope.ts";

type Row = Record<string, unknown>;
const TEMP = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-adenda6-")));
after(() => rmSync(TEMP, { recursive: true, force: true }));

const BASE_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  LC_ALL: "C.UTF-8",
};
const [OTHER_BASE, OTHER_HEAD, THIRD_HEAD] = ["1".repeat(40), "2".repeat(40), "3".repeat(40)];
const TS = "2026-12-25T09:00:00+00:00";
const NOTE = "lineage: v1 r1 without cross-PR lineage (AO_NO_DAEMON=1 turns lineage off)\n";
const SELF = ["--self", "--run-id", "s1"] as const;
const A_REF = "github.com/org-a/app-one#1403";

let seq = 0;
function makeRepo(name: string, remote: string, extraRemote?: readonly [string, string]) {
  const repo = makeFixtureRepo({ remote });
  if (extraRemote !== undefined) repo.git("remote", "add", extraRemote[0], extraRemote[1]);
  writeFileSync(join(repo.cwd, "AGENTS.md"), `## Orchestration\n- Repo-name: ${name}\n`);
  repo.git("add", "AGENTS.md");
  repo.git("commit", "-m", `declare ${name}`);
  const base = repo.git("rev-parse", "HEAD");
  writeFileSync(join(repo.cwd, "file.txt"), "head\n");
  repo.git("add", ".");
  repo.git("commit", "-m", "head");
  const head = repo.git("rev-parse", "HEAD");
  repo.git("update-ref", "refs/remotes/origin/main", base);
  repo.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  return { cwd: repo.cwd, base, head, git: repo.git };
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
    AO_HOST_ID: "host-a6",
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

const argvFor = (
  dir: string,
  ref: string,
  mode: readonly string[],
  assets: string,
  ledger: string,
) => [
  "--ref",
  ref,
  ...mode,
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
  mode: readonly string[],
  rows: readonly Row[],
  opts: {
    assets?: string;
    rc?: number;
    lineage?: boolean;
    holdRefs?: readonly string[] | undefined;
  } = {},
) {
  const sb = makeBox(rows, opts.assets);
  const py = runPython(dir, argvFor(dir, ref, mode, sb.assets, sb.pyLedger), sb.env);
  assert.equal(py.rc, opts.rc ?? 0, py.stdout + py.stderr);
  const beforeFiles = readdirSync(dirname(sb.tsLedger));
  const lockMeter = new LockMeter();
  const tsArgv = argvFor(dir, ref, mode, sb.assets, sb.tsLedger);
  const ts = runReviewRoundCommand(tsArgv, {
    cwd: dir,
    home: sb.home,
    env: { ...sb.env, AO_ALLOW_PYTHON: "0" },
    lockMeter,
  });
  assert.equal(ts.status, "handled", JSON.stringify({ ts, py }));
  if (opts.holdRefs !== undefined) {
    assert.deepEqual([ts.exitCode, ts.stderr], [3, ""], ts.stdout);
    const shown = ref.includes("#") ? `'${ref}'` : ref;
    const tail = tsArgv.slice(2).join(" ");
    const runs = opts.holdRefs
      .map((c) => `run orch.py review-round --ref '${c}' ${tail}`)
      .join(" or ");
    assert.equal(
      ts.stdout,
      `action: hold review-round; ${shown} names no verified repository, so no later command could match its review rows; ` +
        `nothing was written; use ${opts.holdRefs.join(" or ")} in select, dispatch-check and land-check too; ${runs}\n`,
    );
    assert.equal(readFileSync(sb.tsLedger, "utf8"), sb.content);
    assert.deepEqual(readdirSync(dirname(sb.tsLedger)), beforeFiles);
    assert.equal(lockMeter.attempts, 0);
    return;
  }
  assert.equal(ts.exitCode, py.rc);
  if (py.rc === 0) assert.ok(lockMeter.attempts > 0, `expected lock attempts > 0 on write`);
  const own = (s: string) => s.replaceAll(sb.pyLedger, "<L>").replaceAll(sb.tsLedger, "<L>");
  assert.equal(own(ts.stdout), own(py.stdout));
  assert.equal(ts.stderr, opts.lineage === true ? NOTE + py.stderr : py.stderr);
  assert.deepEqual(normRows(sb.tsLedger), normRows(sb.pyLedger));
}

function assertDefer(
  dir: string,
  ref: string,
  mode: readonly string[],
  rows: readonly Row[],
  opts: { assets?: string; reason?: string; pyRc?: number } = {},
) {
  const sb = makeBox(rows, opts.assets);
  const py = runPython(dir, argvFor(dir, ref, mode, sb.assets, sb.pyLedger), sb.env);
  if (opts.pyRc !== undefined) assert.equal(py.rc, opts.pyRc, py.stdout);
  const beforeFiles = readdirSync(dirname(sb.tsLedger));
  const lockMeter = new LockMeter();
  const ts = runReviewRoundCommand(argvFor(dir, ref, mode, sb.assets, sb.tsLedger), {
    cwd: dir,
    home: sb.home,
    env: { ...sb.env, AO_ALLOW_PYTHON: "0" },
    lockMeter,
  });
  assert.deepEqual(
    ts,
    { status: "defer", reason: opts.reason ?? "cross-project ref requires Python admission" },
    `py=${py.rc} ts=${JSON.stringify(ts)}`,
  );
  assert.equal(readFileSync(sb.tsLedger, "utf8"), sb.content);
  assert.deepEqual(readdirSync(dirname(sb.tsLedger)), beforeFiles);
  assert.equal(lockMeter.attempts, 0);
}

const prIdB = (item = "1403"): Row => ({
  version: 1,
  kind: "pr",
  authority: "github.com",
  repo_path: "org-b/app-two",
  item_id: item,
  proof: { fetch: "github.com/org-b/app-two" },
});
const issueIdB = (item = "1403"): Row => ({
  version: 1,
  kind: "issue",
  authority: "github.com",
  repo_path: "org-b/app-two",
  item_id: item,
  proof: { fetch: "github.com/org-b/app-two", route: "issues" },
});
const localIdB = (local_id = "PR-1403"): Row => ({
  version: 1,
  kind: "local",
  namespace: "app-two",
  local_id,
});
const foreignB = (extra: Row = {}): Row => ({
  event: "review-round",
  repo: "app-two",
  ref: "#1403",
  ref_identity: prIdB(),
  base: OTHER_BASE,
  head: OTHER_HEAD,
  ts: TS,
  ...extra,
});

const appOne = makeRepo("app-one", "https://github.com/org-a/app-one.git", [
  "upstream",
  "https://github.com/org-up/app-one.git",
]);

// Family 1: issue, plain local, absent RI (with/without SHA), 4-key unverified without item_kind.
void test("Family 1: issue, plain local, and !tied absent RI pass with parity; invalid shapes defer", (t) => {
  pinUuid(t);
  assertParity(appOne.cwd, A_REF, SELF, [
    foreignB({ ref_identity: issueIdB() }),
    foreignB({ ref: "PR-1403", ref_identity: localIdB() }),
    { event: "select", repo: "app-two", ref: "#1403", ts: TS },
  ]);
  for (const ref of ["#1403", "1403", "PR-#1403"]) {
    assertParity(appOne.cwd, ref, SELF, [foreignB({ ref_identity: issueIdB() })], {
      holdRefs: [A_REF, "github.com/org-up/app-one#1403"],
    });
  }
  assertDefer(appOne.cwd, A_REF, SELF, [
    {
      event: "review-round",
      repo: "app-two",
      ref: "#1403",
      base: OTHER_BASE,
      head: OTHER_HEAD,
      ts: TS,
    },
  ]);
  assertDefer(appOne.cwd, A_REF, SELF, [
    {
      event: "select",
      repo: "app-two",
      ref: "#1403",
      ref_identity: { version: 1, kind: "unverified", item_id: "1403", claim: "" },
      ts: TS,
    },
  ]);
  assertDefer(appOne.cwd, A_REF, SELF, [
    {
      event: "select",
      repo: "app-two",
      ref: "#1403",
      ref_identity: { ...issueIdB(), proof: { fetch: "github.com/org-b/app-two" } },
      ts: TS,
    },
  ]);
});

// Family 2: Extra events, 16 audited root keys, future nested metadata, component exact vs near-miss, escalate.
void test("Family 2: extra events, audited root keys, component boundary, and escalate raw match", (t) => {
  pinUuid(t);
  const metadataRow = foreignB({
    event: "future-custom-event",
    lineage_depth: 2,
    cap_v1: true,
    fix_origin: "r1",
    spend_run: "sr-1",
    missing: true,
    component: "skill:other",
    signature: "sig",
    candidate: appOne.head,
    escalation: "e1",
    request: "req",
    claim: "org-a/app-one",
    issue: "#1403",
    review_run: "s1",
    kind: "pr",
    override: false,
    approved: true,
    target: A_REF,
    review_base: appOne.base,
    review_head: appOne.head,
    merges: [appOne.head],
    future_nested: { sha: appOne.head, num: 1403 },
  });
  assertParity(appOne.cwd, A_REF, SELF, [
    metadataRow,
    foreignB({ event: "dispatch", run_id: "d-1" }),
    foreignB({ event: "friction", note: "ok" }),
    foreignB({ event: "escalate", ref: "#1403" }),
    // Exact component exclusion is skipped even with local head
    foreignB({ component: "skill:agent-orchestration", head: appOne.head }),
  ]);
  // Near-miss component with local head defers!
  assertDefer(
    appOne.cwd,
    A_REF,
    SELF,
    [foreignB({ component: "skill:agent-orchestration-extra", head: appOne.head })],
    { pyRc: 3 },
  );
  // Escalate with exact raw ref of A (no SHA) defers!
  assertDefer(
    appOne.cwd,
    A_REF,
    SELF,
    [{ event: "escalate", repo: "app-two", ref: A_REF, ts: TS }],
    { pyRc: 3 },
  );
});

// Family 3 & 4: Second remote, all 6 _COMMIT_FIELDS (mixed case, no candidate_sha256) vs non-commit SHAs.
void test("Family 3 & 4: second remote & each of 6 commit fields defer; review_base/head/merges/candidate pass", (t) => {
  pinUuid(t);
  assertDefer(
    appOne.cwd,
    A_REF,
    SELF,
    [
      {
        event: "select",
        repo: "app-two",
        ref: "#1403",
        ts: TS,
        ref_identity: {
          version: 1,
          kind: "pr",
          authority: "github.com",
          repo_path: "org-up/app-one",
          item_id: "1403",
          proof: { fetch: "github.com/org-up/app-one" },
        },
      },
    ],
    { pyRc: 3 },
  );
  const mixedHead = appOne.head.slice(0, 20).toUpperCase() + appOne.head.slice(20);
  for (const field of [
    "base",
    "head",
    "old_base",
    "old_head",
    "delta_from",
    "candidate_parent",
  ] as const) {
    assertDefer(
      appOne.cwd,
      A_REF,
      SELF,
      [
        {
          event: "review-round",
          repo: "app-two",
          ref: "#1403",
          ref_identity: prIdB(),
          [field]: mixedHead,
          ts: TS,
        },
      ],
      { pyRc: 3 },
    );
  }
  assertParity(appOne.cwd, A_REF, SELF, [
    {
      event: "review-round",
      repo: "app-two",
      ref: "#1403",
      ref_identity: prIdB(),
      review_base: appOne.base,
      review_head: appOne.head,
      merges: [appOne.head],
      candidate: appOne.head,
      ts: TS,
    },
  ]);
});

// Family 5: Dual-path vetoes WITHOUT SHA, parent pointers, double parent, identity-correction, attempt inheritance.
void test("Family 5: dual-path vetoes without SHA, parent/correction/transfer, and two-row attempt batch", (t) => {
  pinUuid(t);
  for (const [key, val] of [
    ["linked_issues", [A_REF]],
    ["parent_digest", "deadbeef"],
    ["amendment_of", "deadbeef"],
    ["approval", "yes"],
    ["waiver", "w1"],
    ["_unknown_internal", 1],
    ["unknown_identity_field", "x"],
  ] as const) {
    assertDefer(appOne.cwd, A_REF, SELF, [
      { event: "select", repo: "app-two", ref: "#1403", ref_identity: prIdB(), [key]: val, ts: TS },
    ]);
  }
  // Non-hit child pointing to hit row, and double-parent duplicate digest
  const hitRow = { event: "select", repo: "app-two", ref: "#1403", ref_identity: prIdB(), ts: TS };
  const dig = rowDigest(asPyRow(hitRow));
  assertDefer(
    appOne.cwd,
    A_REF,
    SELF,
    [hitRow, { event: "report", repo: "app-two", ref: "other", parent_digest: dig, ts: TS }],
    {
      reason: "unported review history",
    },
  );
  assertDefer(
    appOne.cwd,
    A_REF,
    SELF,
    [
      hitRow,
      hitRow,
      { event: "report", repo: "app-two", ref: "other", parent_digest: dig, ts: TS },
    ],
    {
      reason: "unported review history",
    },
  );
  // identity-correction by row_digest defers
  assertDefer(
    appOne.cwd,
    A_REF,
    SELF,
    [
      hitRow,
      {
        event: "identity-correction",
        row_digest: dig,
        repo: "app-one",
        rehome_from: "app-two",
        ts: TS,
      },
    ],
    { reason: "unported review history" },
  );
  // repo_transfers in assets defers
  assertDefer(appOne.cwd, A_REF, SELF, [hitRow], {
    assets:
      ALIAS_CANON +
      "  review:\n    repo_transfers:\n      github.com/org-b/app-two: github.com/org-a/app-one\n",
    reason: "repo_transfers needs Python",
  });
  // Two project-B rows sharing token, one local, across all attempt keys & none, in BOTH orders -> D; attempt alone -> A.
  for (const attempt of [
    { attempt_key: "k1" },
    { cycle: "c1" },
    { selection: "sel1" },
    { attempt: "a1" },
    {},
  ] as const) {
    const cleanB = foreignB({ run_id: "b-clean", ...attempt });
    const localB = foreignB({ run_id: "b-local", head: appOne.head, ...attempt });
    assertDefer(appOne.cwd, A_REF, SELF, [cleanB, localB], { pyRc: 3 });
    assertDefer(appOne.cwd, A_REF, SELF, [localB, cleanB], { pyRc: 3 });
    assertParity(appOne.cwd, A_REF, SELF, [cleanB]);
  }
});

// Family 6: Concurrent invalidation on verify()/prepare() + control review_run in separate historical row.
void test("Family 6: concurrent tail/remote/rename changes throw Changed; historical review_run passes", (t) => {
  pinUuid(t);
  const repo = makeRepo("app-one", "https://github.com/org-a/app-one.git");
  const cleanB = {
    event: "select",
    repo: "app-two",
    ref: "#1403",
    ref_identity: prIdB(),
    review_run: "s1",
    ts: TS,
  };
  assertParity(repo.cwd, A_REF, SELF, [cleanB]);
  const sb = makeBox([cleanB]);
  const ns: Row = {
    cmd: "review-round",
    ref: A_REF,
    self_review: true,
    run_id: "s1",
    repo_dir: repo.cwd,
    assets: sb.assets,
    ledger: sb.tsLedger,
    now: NOW,
  };
  const adm = admitRound(ns, repo.cwd, sb.env);
  assert.equal(adm.admissionHold("app-one"), undefined);
  // Appending a new row to ledger between read and verify() invalidates!
  writeFileSync(
    sb.tsLedger,
    sb.content +
      JSON.stringify({
        event: "future-evt",
        repo: "app-one",
        ref: "#1403",
        review_run: "s1",
        ts: NOW,
      }) +
      "\n",
  );
  assert.throws(() => adm.verify(), { message: "review inputs changed" });
  // Changing remote URL between read and verify() invalidates!
  const sb2 = makeBox([cleanB]);
  const adm2 = admitRound({ ...ns, ledger: sb2.tsLedger }, repo.cwd, sb2.env);
  assert.equal(adm2.admissionHold("app-one"), undefined);
  repo.git("remote", "add", "mirror", "https://github.com/org-b/app-two.git");
  assert.throws(() => adm2.verify(), { message: "review inputs changed" });
});

// Family 7: --self, --cap, ordinary round, --land (and --la prefix), and shared consumer (dispatch-check).
void test("Family 7: review-round modes pass; --land and shared consumers do not widen", (t) => {
  pinUuid(t);
  const extraRow = foreignB({ event: "dispatch", lineage_depth: 3, head: THIRD_HEAD });
  assertParity(appOne.cwd, A_REF, SELF, [extraRow]);
  assertParity(appOne.cwd, A_REF, ["--cap"], [extraRow], { rc: 3 });
  assertParity(appOne.cwd, A_REF, ["--run-id", "r1", "--result", "clean"], [extraRow], {
    lineage: true,
  });
  // --land and --la prefix MUST defer pre-lock with 0 writes (no widening for --land!)
  for (const landFlag of ["--land", "--la"]) {
    assertDefer(
      appOne.cwd,
      A_REF,
      ["--run-id", "r1", "--result", "clean", landFlag, "--adapter", "github"],
      [extraRow],
    );
  }
  // Shared consumer (dispatch-check via keyed-stands) defers/rejects tied foreign row without widening
  const sb = makeBox([extraRow]);
  assert.throws(
    () =>
      stands(
        "dispatch-check",
        {
          cmd: "dispatch-check",
          ref: A_REF,
          repo_dir: appOne.cwd,
          assets: sb.assets,
          ledger: sb.tsLedger,
          now: NOW,
        },
        { cwd: appOne.cwd, env: sb.env },
      ),
    { message: "cross-project ref requires Python admission" },
  );
});
