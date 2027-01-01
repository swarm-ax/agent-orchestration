import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS, spawnSync } from "../../../tooling/process-timeout.fixture.ts";
import {
  LINEAGE_ACTIONS,
  listRecentPrLineage,
  openOrCreateLineageStore,
  openSafeLineageReader,
} from "../../state-store/entry.ts";
import { parseReviewRound } from "../shared/namespace.ts";
import { runReviewRound, type Row } from "./entry.ts";
import { nodeRoundCapPorts } from "./node-cap-ports.ts";
import { nodeRoundPorts } from "./node-round-ports.ts";

const CLI = new URL("../../cli.ts", import.meta.url).pathname;
const ORCH_PY = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const ROOT = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-s1b-e2e-")));
after(() => rmSync(ROOT, { recursive: true, force: true }));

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

function makeRepo(name: string) {
  const cwd = join(ROOT, `repo-${name}`);
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => {
    const res = spawnSync("git", args, {
      cwd,
      timeout: PROCESS_HANG_TIMEOUT_MS,
      env: COMMIT_ENV,
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  git("init", "-b", "main");
  writeFileSync(join(cwd, "AGENTS.md"), "## Orchestration\n- Repo-name: demo\n");
  writeFileSync(join(cwd, "src.ts"), "export const a = 1;\n");
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "src.ts"), "export const a = 2;\n");
  git("add", ".");
  git("commit", "-m", "pr1");
  const head1 = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "src.ts"), "export const a = 3;\n");
  git("add", ".");
  git("commit", "-m", "pr2");
  const head2 = git("rev-parse", "HEAD");
  return { cwd, base, head1, head2 };
}

function makeSandbox(name: string, extraEnv: Record<string, string | undefined> = {}) {
  const dir = join(ROOT, `sb-${name}`);
  const home = join(dir, "home");
  const cfg = join(home, ".config", "agent-orchestration");
  mkdirSync(cfg, { recursive: true });
  const assets = join(cfg, "assets.yaml");
  const ledger = join(cfg, "ledger.jsonl");
  writeFileSync(assets, "preferences:\n  review:\n    max_rounds: 1\n");
  writeFileSync(ledger, "");
  const env: Record<string, string | undefined> = {
    ...BASE_ENV,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_HOST_ID: `host-${name}`,
    AO_LEDGER_INDEX: "0",
    PYTHONDONTWRITEBYTECODE: "1",
    ...extraEnv,
  };
  return { dir, home, cfg, assets, ledger, env };
}

const readRows = (p: string): Row[] =>
  !existsSync(p)
    ? []
    : readFileSync(p, "utf8")
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => JSON.parse(l) as Row);

function parseNs(argv: readonly string[], cwd: string, home: string): Row {
  const parsed = parseReviewRound(["review-round", ...argv], { cwd, home });
  assert.equal(parsed.status, "ok", JSON.stringify(parsed));
  return parsed.namespace;
}

const roundArgs = (
  ref: string,
  runId: string,
  result: string,
  base: string,
  head: string,
  repoDir: string,
  extra: string[] = [],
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
  "e2e",
  "--repo-dir",
  repoDir,
  ...extra,
];
const cleanArgs = (
  ref: string,
  base: string,
  head: string,
  repoDir: string,
  extra: string[] = [],
) => roundArgs(ref, "r1", "clean", base, head, repoDir, extra);
const closeCapArgs = (ref: string, repoDir: string) => [
  "--ref",
  ref,
  "--cap",
  "--close-and-redesign",
  "--repo-dir",
  repoDir,
];

function runPack(cwd: string, env: Record<string, string | undefined>, ...args: string[]) {
  const cleanEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) cleanEnv[k] = v;
  return spawnSync(process.execPath, [CLI, "review-pack", ...args], {
    cwd,
    encoding: "utf8",
    env: cleanEnv,
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
}

void test(
  "T7: cold readers and deferred rounds create nothing",
  { timeout: PROCESS_HANG_TIMEOUT_MS },
  () => {
    const repo = makeRepo("t7");
    const sb = makeSandbox("t7");
    const freshProfile = join(ROOT, "t7-fresh-profile");
    const freshAssets = join(freshProfile, "assets.yaml");
    const freshDb = join(freshProfile, "lineage.db");
    const env = { ...sb.env, AGENT_ORCHESTRATION_ASSETS: freshAssets };

    const briefNs = parseNs(
      ["--ref", "v1", "--brief", "--repo-dir", repo.cwd, "--assets", freshAssets],
      repo.cwd,
      sb.home,
    );
    const warned: string[] = [];
    assert.throws(
      () =>
        runReviewRound(
          briefNs,
          nodeRoundPorts(briefNs, {
            env,
            cwd: repo.cwd,
            print: () => undefined,
            warn: (l) => warned.push(l),
          }),
        ),
      (err: unknown) => err instanceof Error && err.constructor.name === "Defer",
    );
    assert.equal(existsSync(freshProfile), false);
    assert.equal(existsSync(freshDb), false);
    assert.deepEqual(warned, []);

    const packRes = runPack(
      repo.cwd,
      env,
      "--base",
      repo.base,
      "--head",
      repo.head1,
      "--repo",
      "demo",
      "--pr",
      "v1",
      "--json",
    );
    assert.equal(packRes.status, 0, packRes.stderr);
    assert.equal(packRes.stderr, "");
    assert.equal(existsSync(freshProfile), false);
    assert.equal(existsSync(freshDb), false);
    const json = JSON.parse(packRes.stdout) as {
      lineage?: {
        status: string;
        version: number;
        round: number;
        carry?: { certified: unknown[] };
      };
    };
    assert.ok(json.lineage !== undefined);
    assert.equal(json.lineage.status, "inferred");
    assert.equal(json.lineage.version, 1);
    assert.equal(json.lineage.round, 1);
    assert.deepEqual(json.lineage.carry?.certified, []);

    const findingsNs = parseNs(
      [
        "--ref",
        "v1",
        "--run-id",
        "r1",
        "--result",
        "findings",
        "--finding-class",
        "security=1",
        "--base",
        repo.base,
        "--head",
        repo.head1,
        "--evidence",
        "e2e",
        "--repo-dir",
        repo.cwd,
      ],
      repo.cwd,
      sb.home,
    );
    const r1Warn: string[] = [];
    const rc = runReviewRound(
      findingsNs,
      nodeRoundPorts(findingsNs, {
        env: sb.env,
        cwd: repo.cwd,
        print: () => undefined,
        warn: (l) => r1Warn.push(l),
      }),
    );
    assert.equal(rc, 0);
    assert.deepEqual(r1Warn, []);
    assert.equal(existsSync(join(sb.cfg, "lineage.db")), false);
  },
);

void test(
  "C12: a real redesign passes depth one to v2 r1",
  { timeout: PROCESS_HANG_TIMEOUT_MS },
  () => {
    const repo = makeRepo("t14-t19");
    const sb = makeSandbox("t14-t19");
    const dbPath = join(sb.cfg, "lineage.db");
    writeFileSync(
      sb.ledger,
      `${JSON.stringify({ ts: "2026-01-01T00:00:00+00:00", event: "complete", repo: "demo", ref: "old", run_id: "r0", role: "implementer" })}\n`,
    );
    assert.equal(existsSync(dbPath), false);

    const r1Warn: string[] = [];
    const pr1Ns = parseNs(cleanArgs("v1", repo.base, repo.head1, repo.cwd), repo.cwd, sb.home);
    assert.equal(
      runReviewRound(
        pr1Ns,
        nodeRoundPorts(pr1Ns, {
          env: sb.env,
          cwd: repo.cwd,
          print: () => undefined,
          warn: (l) => r1Warn.push(l),
        }),
      ),
      0,
    );
    assert.deepEqual(r1Warn, []);
    assert.equal(existsSync(dbPath), true);
    assert.equal(lstatSync(dbPath).mode & 0o777, 0o600);

    const closeWarn: string[] = [];
    const closeNs = parseNs(closeCapArgs("v1", repo.cwd), repo.cwd, sb.home);
    assert.equal(
      runReviewRound(
        closeNs,
        nodeRoundCapPorts(closeNs, {
          env: sb.env,
          cwd: repo.cwd,
          print: () => undefined,
          warn: (l) => closeWarn.push(l),
        }),
      ),
      0,
    );
    assert.deepEqual(closeWarn, []);
    assert.equal(readRows(sb.ledger).at(-1)?.decision, "close-and-redesign");
    const reader = openSafeLineageReader(dbPath);
    assert.equal(reader.kind, "ok");
    try {
      const [first] = listRecentPrLineage(reader.store, "demo", 0);
      assert.ok(first !== undefined);
      assert.equal(first.prRef, "v1");
      assert.ok(
        reader.store.db
          .prepare("SELECT 1 FROM rollup_cursors WHERE stream_name='lineage_prune'")
          .get(),
      );
      assert.equal(first.closedHeadSha, repo.head1);
    } finally {
      reader.store.close();
    }

    const packRes = runPack(
      repo.cwd,
      sb.env,
      "--base",
      repo.base,
      "--head",
      repo.head1,
      "--repo",
      "demo",
      "--pr",
      "v2",
      "--json",
    );
    assert.equal(packRes.status, 0, packRes.stderr);
    const packJson = JSON.parse(packRes.stdout) as {
      lineage?: {
        status: string;
        depth: number;
        version: number;
        carry?: { certified: { path: string }[] };
      };
    };
    assert.ok(packJson.lineage !== undefined);
    assert.equal(packJson.lineage.status, "inferred");
    assert.equal(packJson.lineage.depth, 1);
    assert.equal(packJson.lineage.version, 2);
    assert.deepEqual(
      packJson.lineage.carry?.certified.map((c) => c.path),
      ["src.ts"],
    );

    const r2Warn: string[] = [];
    const pr2Ns = parseNs(cleanArgs("v2", repo.base, repo.head2, repo.cwd), repo.cwd, sb.home);
    assert.equal(
      runReviewRound(
        pr2Ns,
        nodeRoundPorts(pr2Ns, {
          env: sb.env,
          cwd: repo.cwd,
          print: () => undefined,
          warn: (l) => r2Warn.push(l),
        }),
      ),
      0,
    );
    assert.deepEqual(r2Warn, []);
    assert.equal(readRows(sb.ledger).find((r) => r.ref === "v2")?.lineage_depth, 1);

    const r3Warn: string[] = [];
    const pr3Ns = parseNs(cleanArgs("v3", repo.base, repo.head2, repo.cwd), repo.cwd, sb.home);
    assert.equal(
      runReviewRound(
        pr3Ns,
        nodeRoundCapPorts(pr3Ns, {
          env: sb.env,
          cwd: repo.cwd,
          print: () => undefined,
          warn: (l) => r3Warn.push(l),
        }),
      ),
      0,
    );
    assert.deepEqual(r3Warn, []);
    assert.equal(readRows(sb.ledger).find((r) => r.ref === "v3")?.lineage_depth, 1);
  },
);

void test(
  "C10: corrupt lineage warns once and preserves bytes",
  { timeout: PROCESS_HANG_TIMEOUT_MS },
  () => {
    const repo = makeRepo("t11-t15");
    const sb = makeSandbox("t11-t15");
    const dbPath = join(sb.cfg, "lineage.db");
    writeFileSync(dbPath, "not sqlite\n", { mode: 0o600 });
    chmodSync(dbPath, 0o600);
    const before = readFileSync(dbPath);
    const warned: string[] = [];
    const ns = parseNs(cleanArgs("v1", repo.base, repo.head1, repo.cwd), repo.cwd, sb.home);
    assert.equal(
      runReviewRound(
        ns,
        nodeRoundPorts(ns, {
          env: sb.env,
          cwd: repo.cwd,
          print: () => undefined,
          warn: (l) => warned.push(l),
        }),
      ),
      0,
    );
    assert.deepEqual(readFileSync(dbPath), before);
    assert.equal(warned.length, 1, JSON.stringify(warned));
    assert.ok(
      warned[0]?.includes(`action: ${LINEAGE_ACTIONS.unreadable}`) === true,
      JSON.stringify(warned),
    );
    assert.equal(readRows(sb.ledger).find((r) => r.ref === "v1")?.lineage_depth, undefined);

    const sb15 = makeSandbox("t15-e2e");
    const stateDb = join(sb15.cfg, "state.db");
    writeFileSync(stateDb, "daemon-owned-0644\n", { mode: 0o644 });
    chmodSync(stateDb, 0o644);
    const stateBefore = readFileSync(stateDb);
    const warn15: string[] = [];
    const ns15 = parseNs(cleanArgs("v1", repo.base, repo.head1, repo.cwd), repo.cwd, sb15.home);
    assert.equal(
      runReviewRound(
        ns15,
        nodeRoundPorts(ns15, {
          env: { ...sb15.env, AO_DAEMON_STATE_STORE: stateDb },
          cwd: repo.cwd,
          print: () => undefined,
          warn: (l) => warn15.push(l),
        }),
      ),
      0,
    );
    assert.deepEqual(warn15, []);
    assert.deepEqual(readFileSync(stateDb), stateBefore);
    assert.equal(lstatSync(join(sb15.cfg, "lineage.db")).mode & 0o777, 0o600);
  },
);

void test(
  "C12: Python and TS writes respect the review lock",
  { timeout: PROCESS_HANG_TIMEOUT_MS },
  () => {
    const repo = makeRepo("t13");
    const sb = makeSandbox("t13");
    const dbPath = join(sb.cfg, "lineage.db");
    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(sb.env)) if (v !== undefined) cleanEnv[k] = v;
    const pythonTurn = (ref: string) =>
      spawnSync(
        "python3",
        [ORCH_PY, "review-round", ...cleanArgs(ref, repo.base, repo.head1, repo.cwd)],
        {
          cwd: repo.cwd,
          env: { ...cleanEnv, AO_ENGINE: "python" },
          encoding: "utf8",
          timeout: PROCESS_HANG_TIMEOUT_MS,
        },
      );
    const pyRes = pythonTurn("py-v1");
    assert.equal(pyRes.status, 0, pyRes.stderr);
    assert.ok(readRows(sb.ledger).some((r) => r.ref === "py-v1"));
    assert.equal(existsSync(dbPath), false);

    type Connection = { exec: (sql: string) => void; location: () => string | null };
    const probeDb = join(sb.dir, "proto.sqlite");
    const probeOpen = openOrCreateLineageStore(probeDb, { nowMs: 1 });
    assert.equal(probeOpen.kind, "ok");
    // oxlint-disable-next-line prototype/compare-directly -- This Node-only test instruments the actual SQLite connection.
    const sqlite = Object.getPrototypeOf(probeOpen.store.db) as Connection;
    probeOpen.store.close();
    const lockPath = `${sb.ledger}.reviews.lock.sqlite`;
    const runObserved = (ns: Row, cap = false) => {
      const events: string[] = [];
      let lockHeld = false;
      const { exec } = sqlite;
      sqlite.exec = function (this: Connection, sql: string) {
        const loc = this.location();
        if (loc === lockPath) {
          if (sql.includes("BEGIN")) {
            lockHeld = true;
            events.push("lock-acquire");
          } else if (sql.includes("COMMIT") || sql.includes("ROLLBACK")) {
            lockHeld = false;
            events.push("lock-release");
          }
        } else if (loc === dbPath && sql.includes("BEGIN IMMEDIATE")) {
          if (lockHeld) events.push("overlap");
          events.push("lineage-write");
        }
        exec.call(this, sql);
      };
      try {
        const factory = cap ? nodeRoundCapPorts : nodeRoundPorts;
        const rc = runReviewRound(
          ns,
          factory(ns, { env: sb.env, cwd: repo.cwd, print: () => undefined }),
        );
        assert.equal(events.includes("overlap"), false);
        return { rc, events };
      } finally {
        sqlite.exec = exec;
      }
    };

    const tsNs = parseNs(cleanArgs("ts-v1", repo.base, repo.head1, repo.cwd), repo.cwd, sb.home);
    const cleanRun = runObserved(tsNs);
    assert.equal(cleanRun.rc, 0);
    const cleanRel = cleanRun.events.lastIndexOf("lock-release");
    const cleanWr = cleanRun.events.indexOf("lineage-write");
    assert.ok(cleanRel > 0 && cleanWr > cleanRel, JSON.stringify(cleanRun.events));

    const beforePython = readFileSync(dbPath);
    const between = pythonTurn("py-v2");
    assert.equal(between.status, 0, between.stderr);
    assert.ok(readRows(sb.ledger).some((r) => r.ref === "py-v2"));
    assert.deepEqual(readFileSync(dbPath), beforePython);
    const closeNs = parseNs(closeCapArgs("ts-v1", repo.cwd), repo.cwd, sb.home);
    const closeRun = runObserved(closeNs, true);
    assert.equal(closeRun.rc, 0);
    const closeRel = closeRun.events.lastIndexOf("lock-release");
    const closeWr = closeRun.events.indexOf("lineage-write");
    assert.ok(closeRel > 0 && closeWr > closeRel, JSON.stringify(closeRun.events));

    const reader = openSafeLineageReader(dbPath);
    assert.equal(reader.kind, "ok");
    try {
      assert.deepEqual(
        listRecentPrLineage(reader.store, "demo", 0).map((r) => r.prRef),
        ["ts-v1"],
      );
      const pyBlobs = reader.store.db
        .prepare("SELECT count(*) AS n FROM certified_blobs WHERE pr_ref = 'py-v1'")
        .get()?.n;
      assert.equal(pyBlobs, 0);
    } finally {
      reader.store.close();
    }
    assert.ok(readdirSync(sb.cfg).includes("lineage.db"));
  },
);

void test(
  "T5/T6: isolated ledger and unsafe directory",
  { timeout: PROCESS_HANG_TIMEOUT_MS },
  () => {
    const repo = makeRepo("t5-t6");
    const sb = makeSandbox("t5-t6");
    const hostDb = join(sb.cfg, "lineage.db");
    const isoDir = join(ROOT, "t5-isolated");
    mkdirSync(isoDir, { recursive: true, mode: 0o700 });
    const isoLedger = join(isoDir, "ledger.jsonl");
    writeFileSync(isoLedger, "");
    const warn5: string[] = [];
    const ns5 = parseNs(
      cleanArgs("v1", repo.base, repo.head1, repo.cwd, ["--ledger", isoLedger]),
      repo.cwd,
      sb.home,
    );
    assert.equal(
      runReviewRound(
        ns5,
        nodeRoundPorts(ns5, {
          env: { ...sb.env, AO_DAEMON_STATE_STORE: hostDb },
          cwd: repo.cwd,
          print: () => undefined,
          warn: (l) => warn5.push(l),
        }),
      ),
      0,
    );
    assert.equal(existsSync(hostDb), false);
    assert.equal(existsSync(join(isoDir, "lineage.db")), true);
    assert.equal(warn5.filter((w) => w.includes("action:")).length, 1);

    const wwDir = join(ROOT, "t6-world-writable");
    mkdirSync(wwDir, { recursive: true });
    chmodSync(wwDir, 0o777);
    const wwLedger = join(wwDir, "suelto.jsonl");
    writeFileSync(wwLedger, "");
    const warn6: string[] = [];
    const ns6 = parseNs(
      cleanArgs("v1", repo.base, repo.head1, repo.cwd, ["--ledger", wwLedger]),
      repo.cwd,
      sb.home,
    );
    assert.equal(
      runReviewRound(
        ns6,
        nodeRoundPorts(ns6, {
          env: sb.env,
          cwd: repo.cwd,
          print: () => undefined,
          warn: (l) => warn6.push(l),
        }),
      ),
      0,
    );
    assert.equal(existsSync(join(wwDir, "suelto.jsonl.lineage.db")), false);
    assert.equal(warn6.length, 1, JSON.stringify(warn6));
    assert.ok(
      warn6[0]?.includes(`action: ${LINEAGE_ACTIONS.unsafeDir}`) === true,
      JSON.stringify(warn6),
    );
  },
);
