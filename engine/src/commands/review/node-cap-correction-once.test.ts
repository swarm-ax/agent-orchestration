// O18-2: autonomous AO_ALLOW_PYTHON=0 tests for post_cap_fix_review=once
// (normal rounds r1..r3, --cap reservation & pending action, bound post-cap correction rounds,
// acceptVerdict clean/nonblocking/blocking/cycle-exhaustion, and lineage.db population).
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

import { openStateStore } from "../../state-store/entry.ts";
import { refIdentity } from "../ledger/attempt.ts";
import type { Row } from "./projection.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

const TEMP = realpathSync(mkdtempSync(join(tmpdir(), "ao-o18-2-")));
after(() => rmSync(TEMP, { recursive: true, force: true }));

const NOW = "2026-12-25T10:00:00Z";
const TS_BASE = "2026-12-25T09:00:00+00:00";
const BASE_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  LC_ALL: "C.UTF-8",
  AO_ALLOW_PYTHON: "0",
  AO_HOST_ID: "host-o18-2",
  AO_LEDGER_INDEX: "0",
  AO_NO_DAEMON: "1",
};
const COMMIT_ENV: Record<string, string> = {
  ...BASE_ENV,
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};
const ASSETS_YAML = [
  "version: 1",
  "providers:",
  "  codex:",
  "    type: codex",
  "    models: [gpt-6-2-sol]",
  "  claude:",
  "    type: claude",
  "    models: [claude-opus-5-5]",
  "preferences:",
  "  review:",
  "    max_rounds: 3",
  "",
].join("\n");

const readRows = (path: string): Row[] =>
  !existsSync(path)
    ? []
    : readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Row);

function makeRepo(name: string, forgeUrl?: string) {
  const cwd = join(TEMP, name);
  const remote = forgeUrl ?? join(TEMP, `${name}-origin.git`);
  mkdirSync(cwd, { recursive: true });
  if (forgeUrl === undefined)
    assert.equal(spawnSync("git", ["init", "--bare", remote], { env: COMMIT_ENV }).status, 0);
  const git = (...args: string[]) => {
    const res = spawnSync("git", args, { cwd, env: COMMIT_ENV, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  git("init", "-b", "main");
  git("remote", "add", "origin", remote);
  writeFileSync(
    join(cwd, "AGENTS.md"),
    '## Orchestration\n- Repo-name: demo\n- Review-options: {"post_cap_fix_review": "once", "on_cap": "final-review", "max_rounds": 3}\n',
  );
  writeFileSync(join(cwd, "app.ts"), "export const v = 1;\n");
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

  const step = (val: string, msg: string) => {
    writeFileSync(join(cwd, "app.ts"), `export const v = ${val};\n`);
    git("add", "app.ts");
    git("commit", "-m", msg);
    return git("rev-parse", "HEAD");
  };
  const h1 = step("2", "r1");
  const h2 = step("3", "r2");
  const h3 = step("4", "r3");
  const hFix = step("5", "fix");
  const hFix2 = step("6", "fix2");
  return { cwd, base, h1, h2, h3, hFix, hFix2, git };
}

function makeSandbox(name: string) {
  const home = join(TEMP, `sb-${name}`, "home");
  const cfg = join(home, ".config/agent-orchestration");
  mkdirSync(cfg, { recursive: true });
  const [assets, ledger] = [join(cfg, "assets.yaml"), join(cfg, "ledger.jsonl")];
  writeFileSync(assets, ASSETS_YAML);
  writeFileSync(ledger, "");
  const env: Record<string, string> = {
    ...BASE_ENV,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
  };
  return { home, assets, ledger, env };
}

function runCli(repoDir: string, sb: ReturnType<typeof makeSandbox>, argv: readonly string[]) {
  return runReviewRoundCommand(
    [...argv, "--repo-dir", repoDir, "--assets", sb.assets, "--ledger", sb.ledger, "--now", NOW],
    { cwd: repoDir, env: sb.env, home: sb.home },
  );
}

function seedSpentRounds(
  repo: ReturnType<typeof makeRepo>,
  sb: ReturnType<typeof makeSandbox>,
  ref: string,
) {
  const rounds: readonly [string, string][] = [
    ["r1", repo.h1],
    ["r2", repo.h2],
    ["r3", repo.h3],
  ];
  for (const [id, head] of rounds) {
    const res = runCli(repo.cwd, sb, [
      "--ref",
      ref,
      "--run-id",
      id,
      "--reviewer",
      "codex:gpt-6-2-sol@high",
      "--implementer",
      "claude-opus-5-5",
      "--result",
      "findings",
      "--finding-class",
      "security=1",
      "--base",
      repo.base,
      "--head",
      head,
      "--evidence",
      `ev-${id}`,
    ]);
    assert.equal(res.status, "handled", JSON.stringify(res));
    assert.equal(res.exitCode, 0, res.stdout);
  }
}

function appendBoundCorrection(
  ledger: string,
  opts: {
    ref: string;
    cycle: string;
    spendRun: string;
    base: string;
    head: string;
    candidate: "ORIGINAL" | "FIX";
    fixOrigin: readonly [string, string] | null;
    selection: string;
    workerRun: string;
  },
) {
  const id = refIdentity("demo", opts.ref);
  const rung = "codex:gpt-6-2-sol@high";
  const rows: Row[] = [
    {
      event: "select-receipt",
      repo: "demo",
      ref: opts.ref,
      run_id: opts.selection,
      role: "reviewer",
      complexity: "hard",
      risk: "high",
      provisional: false,
      service_tier: "default",
      rubric: null,
      rung,
      candidates: [rung],
      score_breakdown: { [rung]: { capability: 50 } },
      cycle: opts.cycle,
      base: opts.base,
      head: opts.head,
      review_families: ["openai", "anthropic"],
      usable_review_families: ["openai", "anthropic"],
      ts: TS_BASE,
      ref_identity: id,
    },
    {
      event: "select",
      repo: "demo",
      ref: opts.ref,
      run_id: opts.selection,
      role: "reviewer",
      complexity: "hard",
      risk: "high",
      rung,
      requested: rung,
      provider: "codex",
      model: "gpt-6-2-sol",
      effort: "high",
      service_tier: "default",
      worker_run: opts.workerRun,
      cycle: opts.cycle,
      base: opts.base,
      head: opts.head,
      ts: TS_BASE,
      ref_identity: id,
    },
    {
      event: "review-cap",
      repo: "demo",
      ref: opts.ref,
      decision: "final-review",
      cycle: opts.cycle,
      cap_v1: 1,
      spend_run: opts.spendRun,
      candidate: opts.candidate,
      fix_origin: opts.fixOrigin,
      base: opts.base,
      head: opts.head,
      selection: opts.selection,
      worker_run: opts.workerRun,
      ts: TS_BASE,
      ref_identity: id,
    },
  ];
  const existing = readFileSync(ledger, "utf8");
  writeFileSync(ledger, `${existing}${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
}

void test("O18-2 r1..r3 on post_cap_fix_review=once answer natively and populate lineage.db", () => {
  const [repo, sb] = [
    makeRepo("r1-r3-once", "https://github.com/acme/demo.git"),
    makeSandbox("r1-r3-once"),
  ];
  const lineageDb = join(sb.home, ".config/agent-orchestration/lineage.db");
  const lineageEnv: Record<string, string> = { ...sb.env };
  delete lineageEnv.AO_NO_DAEMON;
  const lineageSb = { ...sb, env: lineageEnv };
  const ref = "github.com/acme/demo#101";
  const r1 = runCli(repo.cwd, lineageSb, [
    "--ref",
    ref,
    "--run-id",
    "r1",
    "--reviewer",
    "codex:gpt-6-2-sol@high",
    "--implementer",
    "claude-opus-5-5",
    "--result",
    "findings",
    "--finding-class",
    "security=1",
    "--base",
    repo.base,
    "--head",
    repo.h1,
    "--evidence",
    "ev1",
  ]);
  assert.equal(r1.status, "handled", JSON.stringify(r1));
  assert.equal(r1.exitCode, 0, r1.stdout);

  const r2 = runCli(repo.cwd, lineageSb, [
    "--ref",
    ref,
    "--run-id",
    "r2",
    "--reviewer",
    "codex:gpt-6-2-sol@high",
    "--implementer",
    "claude-opus-5-5",
    "--result",
    "findings",
    "--finding-class",
    "security=1",
    "--base",
    repo.base,
    "--head",
    repo.h2,
    "--evidence",
    "ev2",
  ]);
  assert.equal(r2.status, "handled", JSON.stringify(r2));
  assert.equal(r2.exitCode, 0, r2.stdout);

  const r3 = runCli(repo.cwd, lineageSb, [
    "--ref",
    ref,
    "--run-id",
    "r3",
    "--reviewer",
    "codex:gpt-6-2-sol@high",
    "--implementer",
    "claude-opus-5-5",
    "--result",
    "clean",
    "--base",
    repo.base,
    "--head",
    repo.h3,
    "--evidence",
    "ev3",
  ]);
  assert.equal(r3.status, "handled", JSON.stringify(r3));
  assert.equal(r3.exitCode, 0, r3.stdout);
  assert.ok(r3.stdout.includes("round: 3/3 for github.com/acme/demo#101"), r3.stdout);
  assert.equal(readRows(sb.ledger).filter((r) => r.event === "review-round").length, 3);

  // Clean PR under post_cap_fix_review=once certifies its reviewed blob in lineage.db natively.
  const cleanRef = "github.com/acme/demo#102";
  const cleanR1 = runCli(repo.cwd, lineageSb, [
    "--ref",
    cleanRef,
    "--run-id",
    "c1",
    "--reviewer",
    "codex:gpt-6-2-sol@high",
    "--implementer",
    "claude-opus-5-5",
    "--result",
    "clean",
    "--base",
    repo.base,
    "--head",
    repo.h3,
    "--evidence",
    "ev-c1",
  ]);
  assert.equal(cleanR1.status, "handled", JSON.stringify(cleanR1));
  assert.equal(cleanR1.exitCode, 0, cleanR1.stdout);
  const blobOid = repo.git("rev-parse", `${repo.h3}:app.ts`);
  const store = openStateStore(lineageDb);
  try {
    const certified = store.read((db) =>
      db
        .prepare("SELECT repo, pr_ref, path, blob_sha, verified_head_sha FROM certified_blobs")
        .all(),
    ) as readonly Record<string, unknown>[];
    assert.ok(certified.length >= 1, "expected clean round to certify app.ts in lineage.db");
    assert.deepEqual(
      { ...certified.find((c) => c.path === "app.ts") },
      {
        repo: "demo",
        pr_ref: cleanRef,
        path: "app.ts",
        blob_sha: blobOid,
        verified_head_sha: `${repo.h3}?`,
      },
    );
  } finally {
    store.close();
  }
});

void test("O18-2 --cap under post_cap_fix_review=once reserves ORIGINAL and FIX cycles natively", () => {
  const [repo, sb] = [
    makeRepo("cap-once", "https://github.com/acme/demo.git"),
    makeSandbox("cap-once"),
  ];
  const ref = "github.com/acme/demo#201";
  seedSpentRounds(repo, sb, ref);

  const missingRange = runCli(repo.cwd, sb, ["--cap", "--ref", ref]);
  assert.equal(missingRange.status, "handled", JSON.stringify(missingRange));
  assert.equal(missingRange.exitCode, 3, missingRange.stdout);
  assert.ok(missingRange.stdout.includes('--base "$REVIEW_BASE" --head "$PR_HEAD"'));

  const capOrig = runCli(repo.cwd, sb, [
    "--cap",
    "--ref",
    ref,
    "--base",
    repo.base,
    "--head",
    repo.h3,
  ]);
  assert.equal(capOrig.status, "handled", JSON.stringify(capOrig));
  assert.equal(capOrig.exitCode, 0, capOrig.stdout);
  assert.ok(capOrig.stdout.includes("select --role reviewer --final-review"), capOrig.stdout);
  const capRow1 = readRows(sb.ledger)
    .filter((r) => r.event === "review-cap")
    .at(-1);
  assert.ok(capRow1 !== undefined, "expected ORIGINAL review-cap row");
  assert.equal(capRow1.cap_v1, 1);
  assert.equal(capRow1.candidate, "ORIGINAL");
  assert.equal(capRow1.fix_origin, null);
  assert.equal(capRow1.spend_run, "r3");

  const capFix = runCli(repo.cwd, sb, [
    "--cap",
    "--ref",
    ref,
    "--base",
    repo.base,
    "--head",
    repo.hFix,
  ]);
  assert.equal(capFix.status, "handled", JSON.stringify(capFix));
  assert.equal(capFix.exitCode, 0, capFix.stdout);
  const capRow2 = readRows(sb.ledger)
    .filter((r) => r.event === "review-cap")
    .at(-1);
  assert.ok(capRow2 !== undefined, "expected FIX review-cap row");
  assert.equal(capRow2.candidate, "FIX");
  assert.deepEqual(capRow2.fix_origin, [repo.base, repo.hFix]);
  assert.equal(capRow2.cycle, capRow1.cycle);

  // Cycle exhaustion: moving head a second time after FIX origin fails with restore/close action.
  const capExhausted = runCli(repo.cwd, sb, [
    "--cap",
    "--ref",
    ref,
    "--base",
    repo.base,
    "--head",
    repo.hFix2,
  ]);
  assert.equal(capExhausted.status, "handled", JSON.stringify(capExhausted));
  assert.equal(capExhausted.exitCode, 1, capExhausted.stdout);
  assert.ok(capExhausted.stdout.includes(`restore PR head ${repo.hFix}`), capExhausted.stdout);
  assert.ok(capExhausted.stdout.includes("--close-and-redesign"), capExhausted.stdout);
});

void test("O18-2 post-cap FIX correction verdicts: clean, nonblocking follow-up, and blocking findings", () => {
  const cases: readonly {
    readonly name: string;
    readonly extraArgs: readonly string[];
    readonly expectedDecision: "land" | "close-and-redesign";
    readonly expectedCarb: "landed_review" | "redesign_required";
  }[] = [
    {
      name: "clean",
      extraArgs: ["--result", "clean"],
      expectedDecision: "land",
      expectedCarb: "landed_review",
    },
    {
      name: "nonblocking-followup",
      extraArgs: ["--result", "findings", "--finding-class", "follow-up=1"],
      expectedDecision: "land",
      expectedCarb: "landed_review",
    },
    {
      name: "blocking-security",
      extraArgs: ["--result", "findings", "--finding-class", "security=1"],
      expectedDecision: "close-and-redesign",
      expectedCarb: "redesign_required",
    },
  ];

  for (const tc of cases) {
    const [repo, sb] = [makeRepo(`verdict-${tc.name}`), makeSandbox(`verdict-${tc.name}`)];
    const ref = `PR-30-${tc.name}`;
    seedSpentRounds(repo, sb, ref);
    const capFix = runCli(repo.cwd, sb, [
      "--cap",
      "--ref",
      ref,
      "--base",
      repo.base,
      "--head",
      repo.hFix,
    ]);
    assert.equal(capFix.status, "handled", JSON.stringify(capFix));
    assert.equal(capFix.exitCode, 0, capFix.stdout);
    const cycle = String(readRows(sb.ledger).find((r) => r.event === "review-cap")?.cycle);
    appendBoundCorrection(sb.ledger, {
      ref,
      cycle,
      spendRun: "r3",
      base: repo.base,
      head: repo.hFix,
      candidate: "FIX",
      fixOrigin: [repo.base, repo.hFix],
      selection: "sel-fix-1",
      workerRun: "w-fix-1",
    });

    const recorded = runCli(repo.cwd, sb, [
      "--ref",
      ref,
      "--selection",
      "sel-fix-1",
      "--implementer",
      "claude-opus-5-5",
      ...tc.extraArgs,
      "--base",
      repo.base,
      "--head",
      repo.hFix,
      "--evidence",
      "ev-final",
    ]);
    assert.equal(recorded.status, "handled", `${tc.name}: ${JSON.stringify(recorded)}`);
    assert.equal(recorded.exitCode, 0, `${tc.name}: ${recorded.stdout}`);
    const row = readRows(sb.ledger).find((r) => r.run_id === "w-fix-1");
    assert.ok(row !== undefined, `${tc.name}: final row written`);
    assert.equal(row.cap_decision, tc.expectedDecision, tc.name);
    assert.equal(row.carb_state, tc.expectedCarb, tc.name);
    assert.equal(row.cap_cycle, cycle, tc.name);
    assert.equal(row.cap_selection, "sel-fix-1", tc.name);
  }
});
