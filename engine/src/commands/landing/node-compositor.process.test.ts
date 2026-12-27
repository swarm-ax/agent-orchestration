// Real-Python differential and process integration tests for B7a P9b land-check CLI wiring (#617).
// Compares TS landCheckCmd(argv, opts) directly against skills/agent-orchestration/scripts/orch.py
// across local preflight, holds, --write-receipt, --receipt --operation merge/queue, --status,
// one-call, revalidation hold, and pre-write silent Defer invariants (0 dirs/locks/bytes).
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { tryLockDb } from "../shared/lock-db.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import { defaultClosing } from "./entry-p9b1.ts";
import { appendRow, cleanRow, makeRepoFixture, runPy } from "./node-compositor-fixture.test.ts";

function makeAdapter(path: string, body: string): string {
  writeFileSync(
    path,
    `#!/usr/bin/env python3\nimport json, os, sys\nreq = json.load(sys.stdin)\n${body}\n`,
  );
  chmodSync(path, 0o755);
  return path;
}

void test("differential: local preflight hold (no review) and pass (clean review) match Python", () => {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  try {
    const [pyL, tsL] = [join(fx.dir, "state/py.jsonl"), join(fx.dir, "state/ts.jsonl")];
    const nested = join(fx.repo, "nested");
    mkdirSync(nested);
    const args = [
      "--ref",
      "item-1",
      "--risk",
      "low",
      "--repo-dir",
      nested,
      "--base",
      fx.base,
      "--head",
      fx.head,
      "--assets",
      fx.assets,
    ];
    const aliasLedger = join(fx.dir, "state/alias.jsonl");
    const aliasAssets = join(fx.dir, "state/alias.yaml");
    writeFileSync(
      aliasAssets,
      "preferences:\n  ledger:\n    repo_aliases:\n      demo: canonical\n",
    );
    const invalid = [
      ...args.slice(0, -1),
      aliasAssets,
      "--entry",
      "invalid",
      "--ledger",
      aliasLedger,
    ];
    const early = landCheckCmd(invalid, { cwd: fx.repo, env: fx.env });
    assert.equal(early.status, "handled");
    assert.equal(early.exitCode, 3);
    assert.ok(readFileSync(aliasLedger + ".gates.json", "utf8").includes("canonical/"));
    const pyHold = runPy([...args, "--ledger", pyL], fx.repo, fx.env);
    const tsHold = landCheckCmd([...args, "--ledger", tsL], { cwd: fx.repo, env: fx.env });
    const normF = (s: string) => s.replaceAll("ts-f", "F").replaceAll("py-f", "F");
    assert.equal(tsHold.status, "handled");
    assert.equal(tsHold.exitCode, 3);
    assert.equal(tsHold.exitCode, pyHold.exitCode);
    assert.equal(normF(tsHold.stdout), normF(pyHold.stdout));

    const row = cleanRow("item-1", fx.base, fx.head, "rev-1");
    appendRow(pyL, row);
    appendRow(tsL, row);
    const pyPass = runPy([...args, "--ledger", pyL], fx.repo, fx.env);
    const tsPass = landCheckCmd([...args, "--ledger", tsL], { cwd: fx.repo, env: fx.env });
    assert.equal(tsPass.status, "handled", JSON.stringify(tsPass));
    assert.equal(tsPass.exitCode, 0);
    assert.equal(tsPass.exitCode, pyPass.exitCode);
    assert.equal(tsPass.stdout, pyPass.stdout);
    const gates = (path: string) =>
      readFileSync(path, "utf8")
        .trim()
        .split("\n")
        .map((s) => JSON.parse(s) as Record<string, unknown>)
        .filter((r) => r.event === "gate")
        .map((r) => [r.ref, r.reason]);
    assert.equal(gates(pyL).at(-1)?.[1], "resolved-changed");
    assert.deepEqual(gates(tsL), gates(pyL));
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

void test("differential: --write-receipt, --receipt --operation merge, and one-call match Python", () => {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  try {
    const target = "github.com/org/demo#7";
    const range = JSON.stringify({
      repo: "github.com/org/demo",
      target,
      base: fx.base,
      base_ref: "main",
      head: fx.head,
      draft: false,
      merge_queue: false,
    });
    const adapter = makeAdapter(
      join(fx.dir, "merge-adapter.py"),
      `op = req["operation"]\nif op == "read": print(${JSON.stringify(range)})\nelif op == "status": print('{"status":"not admitted"}')\nelif op == "merge": print(json.dumps({"status":"merged","sha":"${fx.head}"}))\nelse: sys.exit(2)`,
    );
    const row = cleanRow(target, fx.base, fx.head, "rev-7");
    const [pyL, tsL] = [join(fx.dir, "state/py-r.jsonl"), join(fx.dir, "state/ts-r.jsonl")];
    appendRow(pyL, row);
    const [pyR, tsR] = [join(fx.dir, "py-r.json"), join(fx.dir, "ts-r.json")];
    const base = [
      "--ref",
      target,
      "--target",
      target,
      "--risk",
      "low",
      "--repo-dir",
      fx.repo,
      "--adapter",
      adapter,
      "--assets",
      fx.assets,
    ];

    const writeArgs = [...base, "--write-receipt", tsR, "--ledger", tsL];
    const noReview = landCheckCmd(writeArgs, { cwd: fx.repo, env: fx.env });
    assert.equal(noReview.status, "handled");
    assert.equal(noReview.exitCode, 3);
    assert.ok(existsSync(tsL + ".gates.json"));
    appendRow(tsL, row);
    const pyW = runPy([...base, "--write-receipt", pyR, "--ledger", pyL], fx.repo, fx.env);
    const tsW = landCheckCmd([...base, "--write-receipt", tsR, "--ledger", tsL], {
      cwd: fx.repo,
      env: fx.env,
    });
    assert.equal(tsW.status, "handled");
    assert.equal(tsW.exitCode, 0);
    assert.equal(pyW.exitCode, 0);
    assert.ok(readFileSync(tsL, "utf8").includes("resolved-changed"));
    const pyRec = JSON.parse(readFileSync(pyR, "utf8")) as Record<string, unknown>;
    const tsRec = JSON.parse(readFileSync(tsR, "utf8")) as Record<string, unknown>;
    assert.equal(tsRec.decision, pyRec.decision);
    assert.equal(tsRec.head, pyRec.head);

    const pyM = runPy(
      [...base, "--receipt", pyR, "--operation", "merge", "--ledger", pyL],
      fx.repo,
      fx.env,
    );
    const tsM = landCheckCmd([...base, "--receipt", tsR, "--operation", "merge", "--ledger", tsL], {
      cwd: fx.repo,
      env: fx.env,
    });
    assert.equal(tsM.status, "handled");
    assert.equal(tsM.exitCode, pyM.exitCode);
    assert.equal(tsM.stdout, pyM.stdout);
    verifyStore(tsL + ".lineage.db", fx.head);
    const lock = new DatabaseSync(tsL + ".reviews.lock.sqlite", { readOnly: true });
    try {
      assert.deepEqual(
        lock
          .prepare(
            "SELECT name FROM sqlite_master WHERE name IN ('pr_lineage','certified_blobs','rollup_cursors')",
          )
          .all(),
        [],
      );
    } finally {
      lock.close();
    }
    let unlocked = false;
    const closing = defaultClosing(
      { cwd: fx.repo, env: fx.env, out: () => undefined },
      tsL,
      fx.repo,
    );
    const again = landCheckCmd(
      [...base, "--receipt", tsR, "--operation", "merge", "--ledger", tsL],
      {
        cwd: fx.repo,
        env: fx.env,
        closing: {
          ...closing,
          recorder: {
            record(c) {
              const held = tryLockDb(tsL + ".reviews.lock.sqlite");
              unlocked = held !== undefined;
              held?.release();
              return closing.recorder.record(c);
            },
          },
        },
      },
    );
    assert.equal(again.status, "handled");
    assert.equal(unlocked, true);

    const [pyO, tsO] = [join(fx.dir, "state/py-o.jsonl"), join(fx.dir, "state/ts-o.jsonl")];
    appendRow(pyO, row);
    appendRow(tsO, row);
    const pyOne = runPy([...base, "--operation", "merge", "--ledger", pyO], fx.repo, fx.env);
    const tsOne = landCheckCmd([...base, "--operation", "merge", "--ledger", tsO], {
      cwd: fx.repo,
      env: fx.env,
    });
    assert.equal(tsOne.status, "handled");
    assert.equal(tsOne.exitCode, pyOne.exitCode);
    assert.equal(tsOne.stdout, pyOne.stdout);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

void test("differential: --operation queue and --status match Python", () => {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Merge-queue: on\n");
  try {
    const target = "github.com/org/demo#15";
    const range = JSON.stringify({
      repo: "github.com/org/demo",
      target,
      base: fx.base,
      base_ref: "main",
      head: fx.head,
      draft: false,
      merge_queue: true,
    });
    const adapter = makeAdapter(
      join(fx.dir, "q-adapter.py"),
      `op = req["operation"]\nif op == "read": print(${JSON.stringify(range)})\nelif op in ("queue", "status"): print('{"status":"pending"}')\nelse: sys.exit(2)`,
    );
    const row = cleanRow(target, fx.base, fx.head, "rev-15");
    const [pyL, tsL] = [join(fx.dir, "state/py-q.jsonl"), join(fx.dir, "state/ts-q.jsonl")];
    appendRow(pyL, row);
    appendRow(tsL, row);
    const [pyR, tsR] = [join(fx.dir, "py-q.json"), join(fx.dir, "ts-q.json")];
    const base = [
      "--ref",
      target,
      "--target",
      target,
      "--risk",
      "low",
      "--repo-dir",
      fx.repo,
      "--adapter",
      adapter,
      "--assets",
      fx.assets,
    ];

    assert.equal(
      runPy([...base, "--write-receipt", pyR, "--ledger", pyL], fx.repo, fx.env).exitCode,
      0,
    );
    const tsW = landCheckCmd([...base, "--write-receipt", tsR, "--ledger", tsL], {
      cwd: fx.repo,
      env: fx.env,
    });
    assert.equal(tsW.status, "handled");
    assert.equal(tsW.exitCode, 0);

    const pyQ = runPy(
      [...base, "--receipt", pyR, "--operation", "queue", "--ledger", pyL],
      fx.repo,
      fx.env,
    );
    const tsQ = landCheckCmd([...base, "--receipt", tsR, "--operation", "queue", "--ledger", tsL], {
      cwd: fx.repo,
      env: fx.env,
    });
    const norm = (s: string) => s.replaceAll("ts-q", "Q").replaceAll("py-q", "Q");
    assert.equal(tsQ.status, "handled");
    assert.equal(tsQ.exitCode, pyQ.exitCode);
    assert.equal(norm(tsQ.stdout), norm(pyQ.stdout));

    const stArgs = ["--status", ...base];
    const pyS = runPy([...stArgs, "--receipt", pyR], fx.repo, fx.env);
    const tsS = landCheckCmd([...stArgs, "--receipt", tsR], { cwd: fx.repo, env: fx.env });
    assert.equal(tsS.status, "handled");
    assert.equal(tsS.exitCode, pyS.exitCode);
    assert.equal(norm(tsS.stdout), norm(pyS.stdout));
    writeFileSync(fx.assets, "- invalid top-level assets\n");
    for (const status of ["pending", "removed", "not admitted", "failure"]) {
      const code = status === "failure" ? 3 : 0;
      makeAdapter(
        adapter,
        code ? "sys.exit(99)" : `print('{"status":"${status}","reason":"retry"}')`,
      );
      const args = [...stArgs, "--receipt", tsR];
      const expected = runPy(args, fx.repo, fx.env);
      assert.equal(expected.exitCode, code);
      assert.deepEqual(landCheckCmd(args, { cwd: fx.repo, env: fx.env }), {
        status: "handled",
        ...expected,
      });
    }
    makeAdapter(adapter, `print('{"status":"merged","sha":"${fx.head}"}')`);
    for (const invalid of ["- invalid\n", "just-a-string\n", null]) {
      rmSync(fx.assets);
      if (invalid === null) mkdirSync(fx.assets);
      else writeFileSync(fx.assets, invalid);
      const args = [...stArgs, "--receipt", tsR];
      const expected = runPy(args, fx.repo, fx.env);
      assert.equal(expected.exitCode, 1, JSON.stringify(expected));
      const files = () => ({
        names: new Set(readdirSync(fx.dir, { recursive: true, encoding: "utf8" })),
        ledger: readFileSync(tsL),
        receipt: readFileSync(tsR),
      });
      const before = files();
      assert.deepEqual(landCheckCmd(args, { cwd: fx.repo, env: fx.env }), {
        status: "defer",
        reason: "merged status needs readable assets",
      });
      assert.deepEqual(files(), before);
    }
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

void test("differential: findings hold, revalidation hold, and pre-lock --plan silent defer", () => {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  try {
    const untouched = join(fx.dir, "untouched");
    const planRes = landCheckCmd(
      [
        "--plan",
        "--ref",
        "item-1",
        "--risk",
        "low",
        "--repo-dir",
        fx.repo,
        "--assets",
        fx.assets,
        "--ledger",
        join(untouched, "ledger.jsonl"),
      ],
      { cwd: fx.repo, env: fx.env },
    );
    assert.equal(planRes.status, "defer");
    assert.equal(existsSync(untouched), false);

    // Findings hold
    const [pyF, tsF] = [join(fx.dir, "state/py-f.jsonl"), join(fx.dir, "state/ts-f.jsonl")];
    const bad = {
      ...cleanRow("item-1", fx.base, fx.head, "rev-f1"),
      result: "findings",
      findings: { correctness: 1 },
    };
    appendRow(pyF, bad);
    appendRow(tsF, bad);
    const fArgs = [
      "--ref",
      "item-1",
      "--risk",
      "low",
      "--repo-dir",
      fx.repo,
      "--base",
      fx.base,
      "--head",
      fx.head,
      "--assets",
      fx.assets,
    ];
    const pyHold = runPy([...fArgs, "--ledger", pyF], fx.repo, fx.env);
    const tsHold = landCheckCmd([...fArgs, "--ledger", tsF], { cwd: fx.repo, env: fx.env });
    const normF = (s: string) => s.replaceAll("ts-f", "F").replaceAll("py-f", "F");
    assert.equal(tsHold.status, "handled");
    assert.equal(tsHold.exitCode, 3);
    assert.equal(tsHold.exitCode, pyHold.exitCode);
    assert.equal(normF(tsHold.stdout), normF(pyHold.stdout));

    // Revalidation hold: ledger mutates between initial read and pre-execution recheck
    const target = "github.com/org/demo#11";
    const range = JSON.stringify({
      repo: "github.com/org/demo",
      target,
      base: fx.base,
      base_ref: "main",
      head: fx.head,
      draft: false,
      merge_queue: false,
    });
    const bad11 = {
      ...cleanRow(target, fx.base, fx.head, "rev-11-bad"),
      result: "findings",
      findings: { correctness: 1 },
    };
    const setupReval = (tag: string, ledger: string) => {
      const [mut, cnt] = [join(fx.dir, `mut-${tag}`), join(fx.dir, `cnt-${tag}`)];
      const ad = makeAdapter(
        join(fx.dir, `reval-${tag}.py`),
        `op = req["operation"]\nif op == "read":\n n = int(open(${JSON.stringify(cnt)}).read()) if os.path.exists(${JSON.stringify(cnt)}) else 0\n open(${JSON.stringify(cnt)}, "w").write(str(n + 1))\n if n == 1: open(${JSON.stringify(ledger)}, "a").write(${JSON.stringify(JSON.stringify(bad11) + "\n")})\n print(${JSON.stringify(range)})\nelif op == "status": print('{"status":"not admitted"}')\nelif op == "merge": open(${JSON.stringify(mut)}, "w").write("X"); print(json.dumps({"status":"merged","sha":"${fx.head}"}))\nelse: sys.exit(2)`,
      );
      appendRow(ledger, cleanRow(target, fx.base, fx.head, "rev-11-ok"));
      return { ad, mut };
    };
    const [pyRL, tsRL] = [join(fx.dir, "state/py-rv.jsonl"), join(fx.dir, "state/ts-rv.jsonl")];
    const [pyR, tsR] = [setupReval("py", pyRL), setupReval("ts", tsRL)];
    const rArgs = (ad: string, l: string) => [
      "--ref",
      target,
      "--target",
      target,
      "--risk",
      "low",
      "--repo-dir",
      fx.repo,
      "--adapter",
      ad,
      "--operation",
      "merge",
      "--assets",
      fx.assets,
      "--ledger",
      l,
    ];
    const pyRv = runPy(rArgs(pyR.ad, pyRL), fx.repo, fx.env);
    const tsRv = landCheckCmd(rArgs(tsR.ad, tsRL), { cwd: fx.repo, env: fx.env });
    assert.equal(tsRv.status, "handled");
    assert.equal(tsRv.exitCode, 3);
    assert.equal(pyRv.exitCode, 3);
    assert.equal(existsSync(pyR.mut), false);
    assert.equal(existsSync(tsR.mut), false);
    assert.deepEqual(
      readdirSync(fx.dir).filter((f) => f === "untouched"),
      [],
    );
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

function verifyStore(path: string, head: string) {
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
    assert.equal(db.prepare("SELECT closed_head_sha FROM pr_lineage").get()?.closed_head_sha, head);
    assert.ok(
      db
        .prepare("SELECT updated_at_ms FROM rollup_cursors WHERE stream_name='lineage_prune'")
        .get(),
    );
  } finally {
    db.close();
  }
}

void test("derived lineage.db respects disable switches, prunes expired blobs and survives busy or corrupt storage", () => {
  const fx = makeRepoFixture();
  try {
    const ledger = join(fx.dir, "state/ledger.jsonl");
    const path = join(fx.dir, "state/lineage.db");
    const close = (extra: Record<string, string> = {}) => {
      const o = { env: { ...fx.env, ...extra }, cwd: fx.repo, out: () => undefined };
      const cl = defaultClosing(o, ledger, fx.repo);
      return cl.recorder.record({
        repo: "demo",
        prRef: "PR-7",
        base: fx.base,
        head: fx.head,
        linkedIssues: [],
      });
    };
    for (const env of [{ AO_LINEAGE: "off" }, { AO_ENGINE: "python" }]) {
      assert.ok((close(env) ?? "").startsWith("note:"));
      assert.equal(existsSync(path), false);
    }
    const locked = new DatabaseSync(path);
    try {
      chmodSync(path, 0o600);
      locked.exec("CREATE TABLE probe(id INTEGER); BEGIN EXCLUSIVE");
      assert.ok((close() ?? "").includes("the state store is locked"));
    } finally {
      locked.close();
      rmSync(path);
    }
    assert.equal(close(), undefined);
    verifyStore(path, fx.head);
    const db = new DatabaseSync(path);
    try {
      db.exec("INSERT INTO certified_blobs VALUES ('demo','PR-8','file','sha','deps','head',1)");
      db.exec("UPDATE rollup_cursors SET updated_at_ms=0 WHERE stream_name='lineage_prune'");
      assert.equal(close(), undefined);
      assert.equal(db.prepare("SELECT * FROM certified_blobs").get(), undefined);
      db.exec("BEGIN IMMEDIATE");
      assert.ok((close() ?? "").startsWith("note:"));
      db.exec("ROLLBACK");
    } finally {
      db.close();
    }
    writeFileSync(path, "corrupt");
    assert.ok((close() ?? "").startsWith("note:"));
    assert.equal(readFileSync(path, "utf8"), "corrupt");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

for (const archived of [false, true]) {
  void test(`differential: landing scans selection floats (archive=${archived})`, (t) => {
    const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
    t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
    const row = cleanRow("item-1", fx.base, fx.head, "rev-1");
    const selection =
      '{"event":"select","repo":"demo","ref":"item-2","score_breakdown":{"metrics":[1.0,1e-05,-0.0,0.0]}}\n';
    const pyL = join(fx.dir, "state/py-float.jsonl");
    const tsL = join(fx.dir, "state/ts-float.jsonl");
    for (const path of [pyL, tsL]) {
      writeFileSync(archived ? path + ".archive-0000000000000001" : path, selection);
      appendRow(path, row);
    }
    const args = [
      "--ref",
      "item-1",
      "--risk",
      "low",
      "--repo-dir",
      fx.repo,
      "--base",
      fx.base,
      "--head",
      fx.head,
      "--assets",
      fx.assets,
      "--ledger",
    ];
    const py = runPy([...args, pyL], fx.repo, fx.env);
    assert.equal(py.exitCode, 0, py.stderr || py.stdout);
    const ts = landCheckCmd([...args, tsL], { cwd: fx.repo, env: fx.env });
    assert.equal(ts.status, "handled", JSON.stringify(ts));
    assert.equal(ts.exitCode, py.exitCode);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);
    assert.ok(
      readFileSync(archived ? tsL + ".archive-0000000000000001" : tsL, "utf8").startsWith(
        selection,
      ),
    );
  });
}

void test("landing's read-only scan still defers on noncanonical counts and integer-like keys", (t) => {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const ledger = join(fx.dir, "state/invalid.jsonl");
  const args = [
    "--ref",
    "item-1",
    "--risk",
    "low",
    "--repo-dir",
    fx.repo,
    "--base",
    fx.base,
    "--head",
    fx.head,
    "--assets",
    fx.assets,
    "--ledger",
    ledger,
  ];
  for (const [fields, reason] of [
    ['"charge_v1":1.0', "review row field charge_v1 is not canonical"],
    ['"max_rounds":3.0', "review row field max_rounds is not canonical"],
    ['"finding_classes":{"security":1.0}', "review row field finding_classes is not canonical"],
    ['"extra":{"0":"x"}', "a review row holds an integer-like key"],
  ]) {
    writeFileSync(ledger, `{"event":"select","repo":"demo","ref":"item-2",${fields}}\n`);
    assert.deepEqual(landCheckCmd(args, { cwd: fx.repo, env: fx.env }), {
      status: "defer",
      reason,
    });
  }
});
