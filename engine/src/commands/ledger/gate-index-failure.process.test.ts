import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test, { after, mock, type TestContext } from "node:test";

import { resetWrite, withBeforeWrite } from "../../slice-router/wrote.ts";
import { nodeStateFiles, recordGate, type Gate, type GatePorts, type PyJson } from "../entry.ts";
import { nodeRoundPorts } from "../review/node-round-ports.ts";
import { runReviewRound } from "../review/review-round.ts";
import { writeCommandGate } from "./command-gate.ts";

const cli = new URL("../../cli.ts", import.meta.url).pathname;
const NOW = "2026-12-25T12:00:00+00:00";
const WARN = "note: gate telemetry could not be recorded; restore the local ledger and gate index";
const ASSETS =
  "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n";
const PLAN = [
  "# Plan",
  "",
  "## Current state",
  "Owner thread: t-1",
  "",
  "| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |",
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  "| a | First | pending | #1 | no |  |  |  |  |",
].join("\n");

const bigIndex =
  JSON.stringify(
    Object.fromEntries(
      Array.from({ length: 100 }, (_, i) => {
        const ref = `demo/item-${i.toString(16).padStart(24, "0")}`;
        return [
          `zeta:${ref}`,
          {
            gate: "zeta",
            ref,
            reason: "old",
            inputs: null,
            grants: {},
            retry_after: null,
            followups: [],
          },
        ];
      }),
    ),
  ) + "\n";

const root = fs.mkdtempSync(join(fs.realpathSync(process.env.TMPDIR ?? "/tmp"), "gate-idx-fail-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));
let seq = 0;
const fresh = () => {
  const dir = join(root, String(seq++));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

function setupRepo(t: TestContext) {
  const dir = fresh();
  const state = join(dir, "state");
  const repo = join(dir, "repo");
  fs.mkdirSync(state);
  fs.mkdirSync(repo);
  const assets = join(state, "assets.yaml");
  const ledger = join(state, "ledger.jsonl");
  fs.writeFileSync(assets, ASSETS);
  fs.writeFileSync(ledger, "");
  fs.writeFileSync(ledger + ".gates.json", "{}\n");
  const git = (args: string[]) => {
    const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
    t.assert.strictEqual(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git(["init", "-q"]);
  git(["remote", "add", "origin", "https://github.com/org/demo.git"]);
  git(["config", "user.email", "t@example.com"]);
  git(["config", "user.name", "Test"]);
  fs.writeFileSync(
    join(repo, "AGENTS.md"),
    "# Repo\n\n## Agent orchestration\n\n- Repo-name: org/demo\n",
  );
  git(["add", "AGENTS.md"]);
  git(["commit", "-q", "-m", "init"]);
  const sha = git(["rev-parse", "HEAD"]);
  git(["update-ref", "refs/remotes/origin/main", sha]);
  git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: dir,
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_HOST_ID: "fixture",
    AO_NO_DAEMON: "1",
    AO_ENGINE: "ts",
    AO_ALLOW_PYTHON: "0",
    TZ: "UTC",
  };
  return { dir, state, repo, assets, ledger, sha, env };
}

const runFsize = (args: string[], cwd: string, env: NodeJS.ProcessEnv) =>
  spawnSync("sh", ["-c", 'ulimit -f 12; exec "$@"', "_", process.execPath, cli, ...args], {
    cwd,
    env,
    encoding: "utf8",
  });

const runCli = (args: string[], cwd: string, env: NodeJS.ProcessEnv) =>
  spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: "utf8" });

for (const spec of [
  {
    name: "surface",
    exit: 3,
    rows: 1,
    args: () => ["surface", "--phases", "3", "--children", "4", "--now", NOW],
    expected: () =>
      [
        "surface: conversation",
        "role: orchestrator",
        "rule: phases",
        WARN,
        "action: ask the owner to authorize a new orchestrator conversation; then rerun surface with --approved",
        "",
      ].join("\n"),
  },
  {
    name: "item",
    exit: 0,
    rows: 1,
    args: (s: ReturnType<typeof setupRepo>) => {
      const plan = join(s.state, "p.md");
      fs.writeFileSync(plan, PLAN);
      return ["item", plan, "a", "--dispatch", "review:1", "--now", NOW];
    },
    expected: (s: ReturnType<typeof setupRepo>) => {
      const book = JSON.parse(
        fs.readFileSync(join(s.state, "p.md.dispatch.json"), "utf8"),
      ) as Record<string, unknown>;
      return [
        WARN,
        `request: ${Object.keys(book)[0]}`,
        "note: target repository unknown; add owner/repo to the ref or Repo: to the plan",
        "action: reconcile the printed dispatch request with the harness before sending again",
        "",
      ].join("\n");
    },
  },
  {
    name: "defer",
    exit: 5,
    rows: 1,
    args: () => [
      "defer",
      "--ref",
      "PR-42",
      "--role",
      "implementer",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--available",
      "claude:claude-opus-5-5,codex:gpt-6-2-sol",
      "--now",
      NOW,
    ],
    expected: () =>
      [
        WARN,
        "action: dispatch codex/gpt-6-2-sol @ low (service_tier=default) now; do not defer PR-42",
        "",
      ].join("\n"),
  },
  {
    name: "review-round",
    exit: 0,
    rows: 2,
    stderr: "lineage: v1 r1 without cross-PR lineage (AO_NO_DAEMON=1 turns lineage off)\n",
    args: (s: ReturnType<typeof setupRepo>) => [
      "review-round",
      "--ref",
      "github.com/org/demo#1",
      "--run-id",
      "run-1",
      "--base",
      s.sha,
      "--head",
      s.sha,
      "--evidence",
      "unit:passed",
      "--result",
      "findings",
      "--now",
      NOW,
    ],
    expected: (s: ReturnType<typeof setupRepo>) =>
      [
        `warning: head already in target main of origin; run git -C ${s.repo} fetch origin && git -C ${s.repo} remote set-head origin --auto, or rerun with --adapter github`,
        "round: 1/3 for github.com/org/demo#1",
        `evidence: ${s.sha}..${s.sha} (full)`,
        WARN,
        "action: fix the findings and re-review the delta",
        "",
      ].join("\n"),
  },
]) {
  void test(`${spec.name} under RLIMIT_FSIZE warns and matches Python literals`, (t: TestContext) => {
    const s = setupRepo(t);
    const args = spec.args(s);
    t.assert.strictEqual(runCli(args, s.repo, s.env).status, spec.exit);
    if (spec.name === "item") t.assert.strictEqual(runCli(args, s.repo, s.env).status, spec.exit);
    fs.writeFileSync(s.ledger + ".gates.json", bigIndex);
    fs.writeFileSync(s.ledger, "");
    const res = runFsize(args, s.repo, s.env);
    t.assert.strictEqual(res.status, spec.exit, res.stderr);
    t.assert.strictEqual(res.stderr, spec.stderr ?? "");
    t.assert.strictEqual(res.stdout, spec.expected(s));
    t.assert.strictEqual(fs.readFileSync(s.ledger, "utf8").trim().split("\n").length, spec.rows);
    t.assert.strictEqual(fs.readFileSync(s.ledger + ".gates.json", "utf8"), bigIndex);
  });
}

const makePorts = (dir: string, ledger: string, rows: unknown[], notes: string[]): GatePorts => ({
  files: nodeStateFiles(dir),
  locks: { lock: (_p, work) => work(), tryLock: (_p, work) => ({ value: work() }) },
  clock: { monotonic: () => 0, sleep: () => {} },
  ledger,
  append: (row) => rows.push(row),
  print: (line) => notes.push(line),
});

const makeGate = (grants: Record<string, PyJson> = {}): Gate => ({
  gate: "surface",
  label: "#1",
  repo: () => "demo",
  now: () => ({ stamp: NOW, micros: 0 }),
  inputs: () => new Map<string, PyJson>([["k", "v"]]),
  retryAfter: null,
  grants: new Map<string, PyJson>(Object.entries(grants)),
});

for (const fault of ["ENOSPC", "EIO"] as const) {
  for (const mode of ["write", "dedup"] as const) {
    void test(`index ${fault} on ${mode} path warns, cleans temp, keeps index`, (t: TestContext) => {
      const dir = fresh();
      const ledger = join(dir, "ledger.jsonl");
      const index = ledger + ".gates.json";
      const rows: unknown[] = [];
      const notes: string[] = [];
      const basePorts = makePorts(dir, ledger, rows, notes);
      if (mode === "dedup") {
        recordGate(basePorts, makeGate(), { reason: "r1" });
        rows.length = 0;
      } else {
        fs.writeFileSync(index, "{}\n");
      }
      const before = fs.readFileSync(index, "utf8");
      const files: GatePorts["files"] = {
        ...basePorts.files,
        atomicText: (p, text) => {
          const key = fault === "ENOSPC" ? "writeFileSync" : "renameSync";
          const orig = fs[key] as (...a: unknown[]) => unknown;
          mock.method(fs, key, (...args: unknown[]) => {
            if (fault === "ENOSPC" || String(args[1]) === p) {
              throw Object.assign(new Error(fault), { code: fault, errno: -28 });
            }
            return orig(...args);
          });
          syncBuiltinESMExports();
          try {
            basePorts.files.atomicText(p, text);
          } finally {
            mock.restoreAll();
            syncBuiltinESMExports();
          }
        },
      };
      recordGate({ ...basePorts, files }, makeGate(mode === "dedup" ? { override: true } : {}), {
        reason: "r1",
      });
      t.assert.deepStrictEqual(notes, [WARN]);
      t.assert.strictEqual(rows.length, mode === "write" ? 1 : 0);
      t.assert.strictEqual(fs.readFileSync(index, "utf8"), before);
      t.assert.deepStrictEqual(
        fs.readdirSync(dir).filter((name) => name.startsWith(".orch-")),
        [],
      );
    });
  }
}

void test("resolving unlink EIO warns and leaves index; failed append leaves index", (t: TestContext) => {
  const dir = fresh();
  const ledger = join(dir, "ledger.jsonl");
  const index = ledger + ".gates.json";
  const rows: unknown[] = [];
  const notes: string[] = [];
  const basePorts = makePorts(dir, ledger, rows, notes);
  recordGate(basePorts, makeGate(), { reason: "r1" });
  const before = fs.readFileSync(index, "utf8");
  rows.length = 0;
  // Mutant: convert only atomicText and not unlink
  const origUnlink = fs.unlinkSync;
  mock.method(fs, "unlinkSync", (...args: unknown[]) => {
    if (args[0] === index) throw Object.assign(new Error("EIO"), { code: "EIO", errno: -5 });
    return (origUnlink as (...a: unknown[]) => void)(...args);
  });
  syncBuiltinESMExports();
  try {
    recordGate(basePorts, makeGate(), null);
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
  t.assert.deepStrictEqual(notes, [WARN]);
  t.assert.strictEqual(rows.length, 1);
  t.assert.strictEqual(fs.readFileSync(index, "utf8"), before);

  // Mutant: write index before append
  notes.length = 0;
  recordGate(
    {
      ...basePorts,
      append: () => {
        throw Object.assign(new Error("EFBIG"), { code: "EFBIG", errno: -27 });
      },
    },
    makeGate(),
    { reason: "r2" },
  );
  t.assert.deepStrictEqual(notes, [WARN]);
  t.assert.strictEqual(fs.readFileSync(index, "utf8"), before);
});

void test("rejected beforeWrite hook on index still aborts", (t: TestContext) => {
  const dir = fresh();
  const ledger = join(dir, "ledger.jsonl");
  const notes: string[] = [];
  const ports = makePorts(dir, ledger, [], notes);
  const abort = new Error("abort index write");
  resetWrite();
  t.assert.throws(
    () =>
      withBeforeWrite(
        () => {
          throw abort;
        },
        () => recordGate(ports, makeGate(), { reason: "r1" }),
      ),
    (err) => err === abort,
  );
  t.assert.deepStrictEqual(notes, []);
});

void test("sticky directory race on gate append does not write foreign ledger", (t: TestContext) => {
  const dir = fresh();
  const ledger = join(dir, "ledger.jsonl");
  const assets = join(dir, "assets.yaml");
  fs.writeFileSync(ledger, "{}\n");
  fs.writeFileSync(ledger + ".gates.json", "{}\n");
  fs.writeFileSync(assets, ASSETS);
  const inode = fs.statSync(ledger).ino;
  const uid = process.geteuid?.() ?? 0;
  try {
    for (const key of ["lstatSync", "statSync", "fstatSync"] as const) {
      const orig = fs[key] as (...args: unknown[]) => fs.Stats | undefined;
      mock.method(fs, key, (...args: unknown[]) => {
        const info = orig(...args);
        if (info === undefined) return info;
        if (args[0] === dir) info.mode = (info.mode & ~0o7777) | 0o1777;
        if (info.ino === inode && fs.existsSync(ledger + ".write.lock.sqlite")) info.uid = uid + 1;
        return info;
      });
    }
    syncBuiltinESMExports();
    const notes = writeCommandGate(
      { cwd: dir, env: { HOME: dir, AO_HOST_ID: "fixture", TZ: "UTC" }, assetsPath: assets },
      ledger,
      {
        gate: "surface",
        label: "demo",
        root: dir,
        repo: "demo",
        now: NOW,
        inputs: null,
        hold: { reason: "conversation-approval" },
      },
    );
    t.assert.deepStrictEqual(notes, [WARN]);
    t.assert.strictEqual(fs.readFileSync(ledger, "utf8"), "{}\n");
    t.assert.strictEqual(fs.readFileSync(ledger + ".gates.json", "utf8"), "{}\n");
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
    resetWrite();
  }
});

void test("review-round warns and exits 0 when index lock creation fails with ENOSPC after row", (t: TestContext) => {
  const s = setupRepo(t);
  const lock = fs.realpathSync(s.ledger) + ".gates.json.lock.sqlite";
  const lines: string[] = [];
  const origOpen = fs.openSync;
  mock.method(fs, "openSync", (...args: unknown[]) => {
    if (args[0] === lock) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC", errno: -28 });
    return (origOpen as (...a: unknown[]) => number)(...args);
  });
  syncBuiltinESMExports();
  try {
    const a = {
      ref: "PR-1",
      run_id: "run-1",
      base: s.sha,
      head: s.sha,
      evidence: ["unit:passed"],
      result: "findings",
      now: NOW,
    };
    const code = runReviewRound(
      a,
      nodeRoundPorts(a, {
        env: s.env,
        cwd: s.repo,
        print: (line) => lines.push(line),
      }),
    );
    t.assert.strictEqual(code, 0);
    t.assert.deepStrictEqual(lines, [
      `warning: head already in target main of origin; run git -C ${s.repo} fetch origin && git -C ${s.repo} remote set-head origin --auto, or rerun with --adapter github`,
      "round: 1/3 for PR-1",
      `evidence: ${s.sha}..${s.sha} (full)`,
      WARN,
      "action: fix the findings and re-review the delta",
    ]);
    t.assert.strictEqual(fs.readFileSync(s.ledger, "utf8").trim().split("\n").length, 1);
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
    resetWrite();
  }
});

void test("review-round with unexecuted items warns and exits 3 when index lock creation fails with ENOSPC after row", (t: TestContext) => {
  const s = setupRepo(t);
  fs.writeFileSync(s.assets, ASSETS + "preferences:\n  evidence_store:\n    enabled: false\n");
  const report = join(s.state, "rep.md");
  fs.writeFileSync(report, "VERDICT: findings\nFINDINGS: other=1\nUNEXECUTED: test pending\n");
  const lock = fs.realpathSync(s.ledger) + ".gates.json.lock.sqlite";
  const lines: string[] = [];
  const origOpen = fs.openSync;
  mock.method(fs, "openSync", (...args: unknown[]) => {
    if (args[0] === lock) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC", errno: -28 });
    return (origOpen as (...a: unknown[]) => number)(...args);
  });
  syncBuiltinESMExports();
  try {
    const a = {
      ref: "PR-1",
      run_id: "run-1",
      base: s.sha,
      head: s.sha,
      evidence: ["unit:passed"],
      from_report: report,
      now: NOW,
    };
    const code = runReviewRound(
      a,
      nodeRoundPorts(a, {
        env: s.env,
        cwd: s.repo,
        print: (line) => lines.push(line),
      }),
    );
    t.assert.strictEqual(code, 3);
    t.assert.deepStrictEqual(lines, [
      `warning: head already in target main of origin; run git -C ${s.repo} fetch origin && git -C ${s.repo} remote set-head origin --auto, or rerun with --adapter github`,
      WARN,
      `action: hold required verification (test pending); set CROSS_FAMILY_OFFERS to current offers outside the implementer's family and run orch.py select --role reviewer --repo-dir ${s.repo} --ref PR-1 --base ${s.sha} --head ${s.sha} --implementer "$IMPLEMENTER" --risk "$REVIEW_RISK" --available "$CROSS_FAMILY_OFFERS"; dispatch a full review covering the items and record with orch.py review-round --repo-dir ${s.repo} --repo demo --ref PR-1 --base ${s.sha} --head ${s.sha} --from-report "$REVIEW_REPORT_FILE" --run-id "$REVIEW_RUN_ID" --evidence "$REVIEW_EVIDENCE" --reviewer "$REVIEWER" --implementer "$IMPLEMENTER"; or have the owner run "\${EDITOR:-vi}" ${s.assets} and append {"repo": "demo", "ref": "PR-1", "base": "${s.sha}", "head": "${s.sha}", "approval": "OWNER_WAIVER_REF", "verification": ["test pending"]} to preferences.review.authorized_exceptions using the waiver link after the owner enables Review-options.allow_authorized_exception on the target`,
    ]);
    t.assert.strictEqual(fs.readFileSync(s.ledger, "utf8").trim().split("\n").length, 1);
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
    resetWrite();
  }
});
