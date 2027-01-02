// Red->green tests for PR #3815 round-1 review findings R1 (remote race), R2 (withoutPython
// identity-correction), and R4 (LockMeter.attempts positive control). Synthetic values only.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";

import { holdLockDb } from "../shared/lock-db.ts";
import { runWithoutPython } from "../shared/standalone.ts";
import {
  makeRepo as makeFixtureRepo,
  NOW,
  pinUuid,
  runPython,
} from "./cra5a-fixtures.process.test.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";
import { LockMeter } from "./reviews-lock.ts";
import { asPyRow, rowDigest } from "./round-scope.ts";

type Row = Record<string, unknown>;
const TEMP = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-r1-fixes-")));
after(() => rmSync(TEMP, { recursive: true, force: true }));

const BASE_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  LC_ALL: "C.UTF-8",
};
const TS = "2026-12-25T09:00:00+00:00";
const B_EP = "github.com/org-b/app-two";

let seq = 0;
function makeRepo(name: string, remote: string) {
  const repo = makeFixtureRepo({ remote });
  writeFileSync(join(repo.cwd, "AGENTS.md"), `## Orchestration\n- Repo-name: ${name}\n`);
  repo.git("add", "AGENTS.md");
  repo.git("commit", "-m", `declare ${name}`);
  const base = repo.git("rev-parse", "HEAD");
  writeFileSync(join(repo.cwd, "file.txt"), "head\n");
  repo.git("add", ".");
  repo.git("commit", "-m", "head");
  repo.git("update-ref", "refs/remotes/origin/main", base);
  repo.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  return repo;
}

function makeBox(rows: readonly Row[]) {
  const dir = join(TEMP, `sb-${seq++}`);
  const home = join(dir, "home");
  const cfg = join(home, ".config/agent-orchestration");
  const [codexHome, claudeDir] = [join(home, ".codex"), join(home, ".claude")];
  for (const p of [cfg, codexHome, claudeDir]) mkdirSync(p, { recursive: true });
  const [assets, pyLedger, tsLedger] = ["assets.yaml", "py.jsonl", "ts.jsonl"].map((f) =>
    join(cfg, f),
  ) as [string, string, string];
  const content = rows.map((r) => JSON.stringify(r) + "\n").join("");
  writeFileSync(assets, "");
  writeFileSync(pyLedger, content);
  writeFileSync(tsLedger, content);
  const env: Record<string, string> = {
    ...BASE_ENV,
    HOME: home,
    CODEX_HOME: codexHome,
    CLAUDE_CONFIG_DIR: claudeDir,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_HOST_ID: "host-r1f",
    AO_LEDGER_INDEX: "0",
    AO_NO_DAEMON: "1",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  return { home, assets, pyLedger, tsLedger, content, env };
}

const R1_SHAPES = [
  [
    "short #N + foreign issue RI",
    "#1403",
    {
      event: "review-round",
      repo: "app-two",
      ref: "#1403",
      ref_identity: {
        version: 1,
        kind: "issue",
        authority: "github.com",
        repo_path: "org-b/app-two",
        item_id: "1403",
        proof: { fetch: B_EP, route: "issues" },
      },
      ts: TS,
    },
  ],
  [
    "bare N + foreign pr RI",
    "1403",
    {
      event: "review-round",
      repo: "app-two",
      ref: "1403",
      ref_identity: {
        version: 1,
        kind: "pr",
        authority: "github.com",
        repo_path: "org-b/app-two",
        item_id: "1403",
        proof: { fetch: B_EP },
      },
      ts: TS,
    },
  ],
  [
    "PR-#N + foreign unverified qualified claim",
    "PR-#1403",
    {
      event: "complete",
      repo: "app-two",
      ref: "https:-github.com-org-b-app-two-pull-1403",
      ref_identity: {
        version: 1,
        kind: "unverified",
        item_kind: "pr",
        item_id: "1403",
        claim: B_EP,
      },
      ts: TS,
    },
  ],
  [
    "short #N + absent RI host/path#N",
    "#1403",
    {
      event: "implementation",
      repo: "app-two",
      ref: `${B_EP}#1403`,
      ts: TS,
    },
  ],
  [
    "local label + foreign row with proof.fetch",
    "feat-1403",
    {
      event: "review-round",
      repo: "app-two",
      ref: "feat-1403",
      ref_identity: {
        version: 1,
        kind: "pr",
        authority: "github.com",
        repo_path: "org-b/app-two",
        item_id: "feat-1403",
        proof: { fetch: B_EP },
      },
      ts: TS,
    },
    ["remote", "add", "mirror", `https://${B_EP}.git`],
  ],
  [
    "short #N + mutating existing origin remote URL",
    "#1403",
    {
      event: "implementation",
      repo: "app-two",
      ref: "#1403",
      ref_identity: {
        version: 1,
        kind: "issue",
        authority: "github.com",
        repo_path: "org-b/app-two",
        item_id: "1403",
        proof: { fetch: B_EP, route: "issues" },
      },
      ts: TS,
    },
    ["remote", "set-url", "origin", `https://${B_EP}.git`],
  ],
  [
    "local label + mutating existing origin remote URL",
    "feat-1403",
    {
      event: "review-round",
      repo: "app-two",
      ref: "feat-1403",
      ref_identity: {
        version: 1,
        kind: "pr",
        authority: "github.com",
        repo_path: "org-b/app-two",
        item_id: "feat-1403",
        proof: { fetch: B_EP },
      },
      ts: TS,
    },
    ["remote", "set-url", "origin", `https://${B_EP}.git`],
  ],
] as const;

for (const entry of R1_SHAPES) {
  const [label, ref, seedRow] = entry;
  const isShort = ref !== "feat-1403";
  const mutation: readonly string[] =
    entry.length === 4 ? entry[3] : ["remote", "add", "mirror", `https://${B_EP}.git`];
  void test(`R1: mutating remotes at lock acquisition defers with 0 writes (${label})`, (t) => {
    const repo = makeRepo("app-one", "https://github.com/org-a/app-one.git");
    const sb = makeBox([seedRow]);
    const held = holdLockDb(`${realpathSync(sb.tsLedger)}.reviews.lock.sqlite`);
    let released = false;
    const release = (): void => {
      if (!released) {
        released = true;
        held.release();
      }
    };
    const wait = Atomics.wait;
    let mutated = false;
    t.mock.method(Atomics, "wait", (...args: Parameters<typeof Atomics.wait>) => {
      if (!mutated) {
        mutated = true;
        repo.git(...mutation);
        release();
      }
      return wait(...args);
    });
    try {
      const argv = [
        "--ref",
        ref,
        "--self",
        "--run-id",
        "s1",
        "--repo-dir",
        repo.cwd,
        "--assets",
        sb.assets,
        "--ledger",
        sb.tsLedger,
        "--now",
        NOW,
      ];
      const ts = runReviewRoundCommand(argv, {
        cwd: repo.cwd,
        home: sb.home,
        env: { ...sb.env, AO_ALLOW_PYTHON: "0" },
      });
      if (isShort) {
        // #3391: fresh unverified short refs hold pre-lock with 0 lock attempts and 0 writes.
        assert.equal(mutated, false, "short ref should hold before lock acquisition");
        assert.equal(ts.status, "handled", JSON.stringify(ts));
        assert.deepEqual([ts.exitCode, ts.stderr], [3, ""], ts.stdout);
        const shown = ref.includes("#") ? `'${ref}'` : ref;
        const canon = "github.com/org-a/app-one#1403";
        assert.equal(
          ts.stdout,
          `action: hold review-round; ${shown} names no verified repository, so no later command could match its review rows; ` +
            `nothing was written; use ${canon} in select, dispatch-check and land-check too; ` +
            `run orch.py review-round --ref '${canon}' ${argv.slice(2).join(" ")}\n`,
        );
        assert.equal(readFileSync(sb.tsLedger, "utf8"), sb.content);
        return;
      }
      assert.equal(mutated, true, "lock wait callback never ran");
      assert.equal(ts.status, "defer", JSON.stringify(ts));
      assert.equal(readFileSync(sb.tsLedger, "utf8"), sb.content);
    } finally {
      release();
    }
  });
}

void test("R2: identity-correction rehoming foreign row with lineage_depth is never skipped under runWithoutPython", (t) => {
  pinUuid(t);
  const repo = makeRepo("app-one", "https://github.com/org-a/app-one.git");
  const priorSelf: Row = {
    event: "self-review",
    repo: "app-two",
    ref: "PR-1403",
    run_id: "s0",
    lineage_depth: 2,
    ref_identity: {
      version: 1,
      kind: "local",
      namespace: "app-two",
      local_id: "PR-1403",
      external: "unverified",
    },
    ts: TS,
  };
  const correction: Row = {
    event: "identity-correction",
    row_digest: rowDigest(asPyRow(priorSelf)),
    repo: "app-one",
    rehome_from: "app-two",
    identity: {
      version: 1,
      kind: "pr",
      authority: "github.com",
      repo_path: "org-a/app-one",
      item_id: "1403",
      proof: { fetch: "github.com/org-a/app-one" },
    },
    ts: TS,
  };
  const sb = makeBox([priorSelf, correction]);
  const argv = (ledger: string) => [
    "--ref",
    "github.com/org-a/app-one#1403",
    "--self",
    "--run-id",
    "s1",
    "--repo-dir",
    repo.cwd,
    "--assets",
    sb.assets,
    "--ledger",
    ledger,
    "--now",
    NOW,
  ];
  const py = runPython(repo.cwd, argv(sb.pyLedger), sb.env);
  assert.ok(py.stdout.includes("self-review: 2/2"), py.stdout);
  const ts = runWithoutPython(() =>
    runReviewRoundCommand(argv(sb.tsLedger), {
      cwd: repo.cwd,
      home: sb.home,
      env: { ...sb.env, AO_ALLOW_PYTHON: "0" },
    }),
  );
  assert.equal(ts.status, "defer", JSON.stringify(ts));
  assert.equal(readFileSync(sb.tsLedger, "utf8"), sb.content);
});

void test("R4: LockMeter.attempts > 0 on a real handled write and === 0 on pre-lock defer", (t) => {
  pinUuid(t);
  const repo = makeRepo("app-one", "https://github.com/org-a/app-one.git");
  const sbWrite = makeBox([]);
  const writeMeter = new LockMeter();
  const written = runReviewRoundCommand(
    [
      "--ref",
      "github.com/org-a/app-one#1403",
      "--self",
      "--run-id",
      "s1",
      "--repo-dir",
      repo.cwd,
      "--assets",
      sbWrite.assets,
      "--ledger",
      sbWrite.tsLedger,
      "--now",
      NOW,
    ],
    {
      cwd: repo.cwd,
      home: sbWrite.home,
      env: { ...sbWrite.env, AO_ALLOW_PYTHON: "0" },
      lockMeter: writeMeter,
    },
  );
  assert.equal(written.status, "handled", JSON.stringify(written));
  assert.ok(writeMeter.attempts > 0, `expected attempts > 0, got ${writeMeter.attempts}`);

  const sbDefer = makeBox([
    { event: "review-round", repo: "app-two", ref: "#1403", linked_issues: ["#1403"], ts: TS },
  ]);
  const deferMeter = new LockMeter();
  const deferred = runReviewRoundCommand(
    [
      "--ref",
      "github.com/org-a/app-one#1403",
      "--self",
      "--run-id",
      "s1",
      "--repo-dir",
      repo.cwd,
      "--assets",
      sbDefer.assets,
      "--ledger",
      sbDefer.tsLedger,
      "--now",
      NOW,
    ],
    {
      cwd: repo.cwd,
      home: sbDefer.home,
      env: { ...sbDefer.env, AO_ALLOW_PYTHON: "0" },
      lockMeter: deferMeter,
    },
  );
  assert.equal(deferred.status, "defer", JSON.stringify(deferred));
  assert.equal(deferMeter.attempts, 0);
});
