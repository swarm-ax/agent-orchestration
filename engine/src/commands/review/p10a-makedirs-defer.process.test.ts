// #617 B7a P10a: Architect Check #64 (makedirs never runs before the last possible Defer)
// and folded review barrel exports in entry.ts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { after, test } from "node:test";

import { refIdentity } from "../ledger/attempt.ts";
import { parseReviewRound } from "../shared/namespace.ts";
import * as rev from "./entry.ts";
import { nodeRoundCapPorts } from "./node-cap-ports.ts";
import { nodeRoundPorts } from "./node-round-ports.ts";
import { Defer } from "./report-text.ts";

const join = (...parts: string[]) => parts.join("/").replaceAll("//", "/");
const TEMP = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-p10a-check64-")));
after(() => rmSync(TEMP, { recursive: true, force: true }));

const BASE_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  LC_ALL: "C.UTF-8",
};
const COMMIT_ENV: Record<string, string> = {
  ...BASE_ENV,
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};

function makeRepo(name: string, agentsText = "## Orchestration\n- Repo-name: demo\n") {
  const cwd = join(TEMP, name);
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => {
    const res = spawnSync("git", args, { cwd, env: COMMIT_ENV, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  git("init", "-b", "main");
  writeFileSync(join(cwd, "AGENTS.md"), agentsText);
  writeFileSync(join(cwd, "app.ts"), "export const v = 1;\n");
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "app.ts"), "export const v = 2;\n");
  git("add", ".");
  git("commit", "-m", "c1");
  const head = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "app.ts"), "export const v = 3;\n");
  git("add", ".");
  git("commit", "-m", "c2");
  return { cwd, base, head, head2: git("rev-parse", "HEAD") };
}

function makeEnv(name: string, assetsText = "") {
  const dir = join(TEMP, `sb-${name}`);
  const home = join(dir, "home");
  const cfg = join(home, ".config/agent-orchestration");
  mkdirSync(cfg, { recursive: true });
  const assets = join(cfg, "assets.yaml");
  writeFileSync(assets, assetsText);
  const env: Record<string, string> = {
    ...BASE_ENV,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_HOST_ID: "host-p10a",
    AO_LEDGER_INDEX: "0",
    AO_NO_DAEMON: "1",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  return { dir, home, cfg, assets, env };
}

const parsedNs = (argv: readonly string[], cwd: string, home: string): rev.Row => {
  const res = parseReviewRound(["review-round", ...argv], { cwd, home });
  assert.equal(res.status, "ok", JSON.stringify(res));
  return res.namespace;
};

void test("temporary P4c and P5 barrels are folded into review/entry.ts and removed", () => {
  const reviewDir = new URL("./", import.meta.url).pathname;
  assert.equal(existsSync(join(reviewDir, "entry-p4c.ts")), false, "entry-p4c.ts must be removed");
  assert.equal(existsSync(join(reviewDir, "entry-p5.ts")), false, "entry-p5.ts must be removed");
  const exported = rev as Readonly<Record<string, unknown>>;
  for (const name of [
    "nodeRoundPorts",
    "nodeRecordPorts",
    "nodeGatePorts",
    "nodeTarget",
    "nowIso",
    "reportStorePossible",
    "nodeRoundCapPorts",
    "nodeCapDecideHooks",
    "nodeCapHistory",
    "evaluateNodeCapRecovery",
    "evaluateNodeCapReplacement",
    "readLinkedIssueRows",
    "validateLinkedResolutions",
  ]) {
    assert.equal(typeof exported[name], "function", `entry.ts must export ${name}`);
  }
});

void test("Architect Check #64: makedirs never runs before late hygiene_paths Defer", () => {
  const repo = makeRepo(
    "hygiene",
    '## Orchestration\n- Repo-name: demo\n- Review-options: {"hygiene_paths": ["*.ts"]}\n',
  );
  const sb = makeEnv("hygiene");
  for (const [label, factory] of [
    ["nodeRoundCapPorts", nodeRoundCapPorts],
    ["nodeRoundPorts", nodeRoundPorts],
  ] as const) {
    const missingDir = join(TEMP, `uncreated-hygiene-${label}`);
    const ledger = join(missingDir, "nested/ledger.jsonl");
    const ns = parsedNs(
      [
        "--ref",
        "PR-64",
        "--run-id",
        "r1",
        "--result",
        "clean",
        "--base",
        repo.base,
        "--head",
        repo.head,
        "--evidence",
        "ev1",
        "--repo-dir",
        repo.cwd,
        "--ledger",
        ledger,
        "--now",
        "2026-12-25T10:00:00Z",
      ],
      repo.cwd,
      sb.home,
    );
    const out: string[] = [];
    assert.throws(
      () =>
        rev.runReviewRound(
          ns,
          factory(ns, { env: sb.env, cwd: repo.cwd, print: (l: string) => out.push(l) }),
        ),
      Defer,
      label,
    );
    assert.deepEqual(
      [out.length, existsSync(missingDir), existsSync(`${ledger}.reviews.lock.sqlite`)],
      [0, false, false],
      `${label}: makedirs must not create folder before hygiene_paths Defer`,
    );
  }
});

void test("Architect Check #64: nodeRoundPorts defers --delta-from before makedirs creates folder", () => {
  const repo = makeRepo("delta-p4c");
  const sb = makeEnv("delta-p4c");
  const missingDir = join(TEMP, "uncreated-delta-p4c");
  const ledger = join(missingDir, "nested/ledger.jsonl");
  const ns = parsedNs(
    [
      "--ref",
      "PR-65",
      "--run-id",
      "r1",
      "--result",
      "clean",
      "--base",
      repo.base,
      "--head",
      repo.head2,
      "--delta-from",
      repo.head,
      "--evidence",
      "ev1",
      "--repo-dir",
      repo.cwd,
      "--ledger",
      ledger,
      "--now",
      "2026-12-25T10:00:00Z",
    ],
    repo.cwd,
    sb.home,
  );
  const out: string[] = [];
  assert.throws(
    () =>
      rev.runReviewRound(
        ns,
        nodeRoundPorts(ns, { env: sb.env, cwd: repo.cwd, print: (l: string) => out.push(l) }),
      ),
    Defer,
  );
  assert.deepEqual(
    [out.length, existsSync(missingDir), existsSync(`${ledger}.reviews.lock.sqlite`)],
    [0, false, false],
  );
});

void test("Architect Check #64: late candidate_sha256 and non-ASCII select Defer leave no lockfile or writes", () => {
  const repo = makeRepo("late-defers");
  // Case A: replay of a row carrying candidate_sha256 triggers tail.ci Defer inside recordReview.
  const sbCand = makeEnv("cand-defer");
  const candLedger = join(sbCand.cfg, "ledger.jsonl");
  const candSeed = `${JSON.stringify({
    event: "review-round",
    repo: "demo",
    ref: "PR-66",
    run_id: "r1",
    role: "reviewer",
    result: "clean",
    base: repo.base,
    head: repo.head,
    dirty: false,
    candidate_sha256: "a".repeat(64),
    ts: "2026-12-25T09:00:00+00:00",
    ref_identity: refIdentity("demo", "PR-66"),
  })}\n`;
  writeFileSync(candLedger, candSeed);
  const candNs = parsedNs(
    [
      "--ref",
      "PR-66",
      "--run-id",
      "r1",
      "--result",
      "clean",
      "--base",
      repo.base,
      "--head",
      repo.head,
      "--evidence",
      "ev1",
      "--repo-dir",
      repo.cwd,
      "--ledger",
      candLedger,
      "--now",
      "2026-12-25T10:00:00Z",
    ],
    repo.cwd,
    sbCand.home,
  );
  const candOut: string[] = [];
  const mkdirCalls: string[] = [];
  const origMkdir = fs.mkdirSync;
  fs.mkdirSync = ((p: fs.PathLike, opts?: fs.MakeDirectoryOptions) => {
    mkdirCalls.push(String(p));
    return origMkdir(p, opts);
  }) as typeof fs.mkdirSync;
  syncBuiltinESMExports();
  try {
    assert.throws(
      () =>
        rev.runReviewRound(
          candNs,
          nodeRoundCapPorts(candNs, {
            env: sbCand.env,
            cwd: repo.cwd,
            print: (l: string) => candOut.push(l),
          }),
        ),
      Defer,
    );
  } finally {
    fs.mkdirSync = origMkdir;
    syncBuiltinESMExports();
  }
  assert.deepEqual(
    [
      candOut.length,
      mkdirCalls.length,
      readFileSync(candLedger, "utf8") === candSeed,
      existsSync(`${candLedger}.reviews.lock.sqlite`),
    ],
    [0, 0, true, false],
    "candidate_sha256 Defer must not call makedirs, create reviews lockfile, or write",
  );

  // Case B: non-ASCII select row triggers reportInputs -> rungModel Defer inside recordReview.
  const sbRung = makeEnv("rung-defer");
  const rungLedger = join(sbRung.cfg, "ledger.jsonl");
  const rungSeed = `${JSON.stringify({
    event: "select",
    role: "implementer",
    repo: "demo",
    ref: "PR-67",
    effective: "claude:modël@high",
    ts: "2026-12-25T09:00:00+00:00",
  })}\n`;
  writeFileSync(rungLedger, rungSeed);
  const rungNs = parsedNs(
    [
      "--ref",
      "PR-67",
      "--run-id",
      "r1",
      "--result",
      "clean",
      "--base",
      repo.base,
      "--head",
      repo.head,
      "--evidence",
      "ev1",
      "--repo-dir",
      repo.cwd,
      "--ledger",
      rungLedger,
      "--now",
      "2026-12-25T10:00:00Z",
    ],
    repo.cwd,
    sbRung.home,
  );
  const rungOut: string[] = [];
  const rungMkdirCalls: string[] = [];
  fs.mkdirSync = ((p: fs.PathLike, opts?: fs.MakeDirectoryOptions) => {
    rungMkdirCalls.push(String(p));
    return origMkdir(p, opts);
  }) as typeof fs.mkdirSync;
  syncBuiltinESMExports();
  try {
    assert.throws(
      () =>
        rev.runReviewRound(
          rungNs,
          nodeRoundCapPorts(rungNs, {
            env: sbRung.env,
            cwd: repo.cwd,
            print: (l: string) => rungOut.push(l),
          }),
        ),
      Defer,
    );
  } finally {
    fs.mkdirSync = origMkdir;
    syncBuiltinESMExports();
  }
  assert.deepEqual(
    [
      rungOut.length,
      rungMkdirCalls.length,
      readFileSync(rungLedger, "utf8") === rungSeed,
      existsSync(`${rungLedger}.reviews.lock.sqlite`),
    ],
    [0, 0, true, false],
    "non-ASCII select rung Defer must not call makedirs, create reviews lockfile, or write",
  );
});

void test("Architect Check #66: --cap pre-lock Defer creates 0 dirs and 0 lockfiles", () => {
  const repo = makeRepo("cap-prelock");
  const sb = makeEnv("cap-prelock", "preferences:\n  review:\n    post_cap_fix_review: once\n");
  const missingDir = join(TEMP, "uncreated-cap-prelock");
  const ledger = join(missingDir, "nested/ledger.jsonl");
  const ns = parsedNs(
    ["--cap", "--ref", "PR-68", "--repo-dir", repo.cwd, "--ledger", ledger],
    repo.cwd,
    sb.home,
  );
  const out: string[] = [];
  assert.throws(
    () =>
      rev.runReviewRound(
        ns,
        nodeRoundCapPorts(ns, { env: sb.env, cwd: repo.cwd, print: (l: string) => out.push(l) }),
      ),
    Defer,
  );
  assert.deepEqual(
    [out.length, existsSync(missingDir), existsSync(`${ledger}.reviews.lock.sqlite`)],
    [0, false, false],
    "--cap pre-lock Defer must create 0 dirs and 0 lockfiles",
  );
});

void test("Architect Check #66: post-lock state flip returns fail-closed exit 1 with action: (record & cap)", () => {
  const repo = makeRepo("postlock-flip");
  const adjRow = `${JSON.stringify({
    event: "review-round",
    repo: "demo",
    ref: "PR-69",
    run_id: "r-concurrent",
    role: "reviewer",
    result: "findings",
    finding_classes: { security: 1 },
    adjudication_ids: ["adj-1"],
    ts: "2026-12-25T09:00:00+00:00",
    ref_identity: refIdentity("demo", "PR-69"),
  })}\n`;

  // Case 1: review-round record flips to adjudicated under the lock (after preflight passed).
  const sbRec = makeEnv("postlock-rec");
  const recLedger = join(sbRec.cfg, "ledger.jsonl");
  writeFileSync(recLedger, "");
  const recNs = parsedNs(
    [
      "--ref",
      "PR-69",
      "--run-id",
      "r1",
      "--result",
      "clean",
      "--base",
      repo.base,
      "--head",
      repo.head,
      "--evidence",
      "ev1",
      "--repo-dir",
      repo.cwd,
      "--ledger",
      recLedger,
      "--now",
      "2026-12-25T10:00:00Z",
    ],
    repo.cwd,
    sbRec.home,
  );
  const recOut: string[] = [];
  let injectedRec = false;
  const origMkdir = fs.mkdirSync;
  fs.mkdirSync = ((p: fs.PathLike, opts?: fs.MakeDirectoryOptions) => {
    const res = origMkdir(p, opts);
    if (!injectedRec && String(p) === sbRec.cfg) {
      injectedRec = true;
      writeFileSync(recLedger, adjRow);
    }
    return res;
  }) as typeof fs.mkdirSync;
  syncBuiltinESMExports();
  let recRc: number;
  try {
    recRc = rev.runReviewRound(
      recNs,
      nodeRoundCapPorts(recNs, {
        env: sbRec.env,
        cwd: repo.cwd,
        print: (l: string) => recOut.push(l),
      }),
    );
  } finally {
    fs.mkdirSync = origMkdir;
    syncBuiltinESMExports();
  }
  assert.equal(injectedRec, true, "concurrent state flip must have been injected at makedirs");
  assert.equal(recRc, 1, `post-lock state flip must fail closed with exit 1: ${recOut.join("\n")}`);
  assert.ok(
    recOut.some((l) => l.startsWith("action: ")),
    `expected action: line, got ${JSON.stringify(recOut)}`,
  );

  // Case 2: --cap flips to adjudicated under runCapLock (after precheckDecide + dry-run passed).
  const sbCap = makeEnv("postlock-cap", "preferences:\n  review:\n    max_rounds: 1\n");
  const capLedger = join(sbCap.cfg, "ledger.jsonl");
  const prior = `${JSON.stringify({
    event: "review-round",
    repo: "demo",
    ref: "PR-69",
    run_id: "r0",
    role: "reviewer",
    result: "findings",
    finding_classes: { security: 1 },
    base: repo.base,
    head: repo.head,
    dirty: false,
    charge_v1: 1,
    ts: "2026-12-25T08:00:00+00:00",
    ref_identity: refIdentity("demo", "PR-69"),
  })}\n`;
  writeFileSync(capLedger, prior);
  const capNs = parsedNs(
    [
      "--cap",
      "--ref",
      "PR-69",
      "--base",
      repo.base,
      "--head",
      repo.head,
      "--repo-dir",
      repo.cwd,
      "--ledger",
      capLedger,
      "--now",
      "2026-12-25T10:00:00Z",
    ],
    repo.cwd,
    sbCap.home,
  );
  const capOut: string[] = [];
  let injectedCap = false;
  fs.mkdirSync = ((p: fs.PathLike, opts?: fs.MakeDirectoryOptions) => {
    const res = origMkdir(p, opts);
    if (!injectedCap && String(p) === sbCap.cfg) {
      injectedCap = true;
      writeFileSync(capLedger, prior + adjRow);
    }
    return res;
  }) as typeof fs.mkdirSync;
  syncBuiltinESMExports();
  let capRc: number;
  try {
    capRc = rev.runReviewRound(
      capNs,
      nodeRoundCapPorts(capNs, {
        env: sbCap.env,
        cwd: repo.cwd,
        print: (l: string) => capOut.push(l),
      }),
    );
  } finally {
    fs.mkdirSync = origMkdir;
    syncBuiltinESMExports();
  }
  assert.equal(injectedCap, true, "concurrent cap state flip must have been injected at makedirs");
  assert.equal(
    capRc,
    1,
    `cap post-lock state flip must fail closed with exit 1: ${capOut.join("\n")}`,
  );
  assert.ok(
    capOut.some((l) => l.startsWith("action: ")),
    `expected action: line for cap, got ${JSON.stringify(capOut)}`,
  );
});
