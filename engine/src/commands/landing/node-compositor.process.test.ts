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
import {
  appendRow,
  git,
  cleanRow,
  makeAdapter,
  makeRepoFixture,
  runPy,
} from "./node-compositor-fixture.test.ts";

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

void test("differential: receipt and one-call merges with global provider aliases match Python", () => {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  try {
    writeFileSync(fx.assets, "providers: [{id: pool, aliases: [shortcut]}]\n", { flag: "a" });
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

    const offline = { ...fx.env, AO_NO_DAEMON: "1" };
    const pyM = runPy(
      [...base, "--receipt", pyR, "--operation", "merge", "--ledger", pyL],
      fx.repo,
      offline,
    );
    const tsM = landCheckCmd([...base, "--receipt", tsR, "--operation", "merge", "--ledger", tsL], {
      cwd: fx.repo,
      env: offline,
    });
    assert.equal(tsM.status, "handled");
    assert.equal(tsM.exitCode, pyM.exitCode);
    assert.equal(tsM.stdout, pyM.stdout);
    assert.equal(tsM.stderr, pyM.stderr);
    assert.equal(existsSync(pyL + ".lineage.db"), false);
    assert.equal(existsSync(tsL + ".lineage.db"), false);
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
    verifyStore(tsL + ".lineage.db", fx.head);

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

void test("differential: findings hold, revalidation hold, and pre-lock --plan writes nothing", () => {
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
    assert.equal(planRes.status, "handled");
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

for (const form of ["01", "04", "07", "text-only"]) {
  void test("daemon-free receipt consumption matches Python for live form " + form, (t) => {
    const delta = form === "text-only";
    const policy = delta ? '- Review-options: {"text_only_paths":["README.md"]}\n' : "";
    const fx = makeRepoFixture(
      "## Orchestration\n- Repo-name: demo\n- Land: squash merge\n" + policy,
    );
    t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
    if (delta) {
      writeFileSync(join(fx.repo, "README.md"), "updated\n");
      git(fx.repo, ["commit", "-qam", "docs"]);
    }
    const head = git(fx.repo, ["rev-parse", "HEAD"]);
    const target = "github.com/org/demo#17";
    const range = JSON.stringify({
      repo: "github.com/org/demo",
      target,
      base: fx.base,
      base_ref: "main",
      head,
      draft: false,
      merge_queue: false,
    });
    const adapter = makeAdapter(
      join(fx.dir, "merge"),
      `op = req["operation"]\nif op == "read": print(${JSON.stringify(range)})\nelif op == "status": print('{"status":"not admitted"}')\nelif op == "merge": print('{"status":"merged","sha":"${head}"}')\nelse: sys.exit(2)`,
    );
    const env = { ...fx.env, AO_NO_DAEMON: "1", AO_OFFLINE: "1", AO_LEDGER_CACHE: "0" };
    const ledger = join(fx.dir, "state/ledger.jsonl");
    const args = [
      "--adapter",
      adapter,
      "--ref",
      target,
      "--repo-name",
      "demo",
      "--risk",
      "low",
      "--target",
      target,
      "--assets",
      fx.assets,
      "--ledger",
      ledger,
      ...(form === "07" ? [] : ["--repo", fx.repo]),
      ...(form === "04" ? [] : ["--base", fx.base, "--head", head]),
    ];
    appendRow(ledger, cleanRow(target, fx.base, fx.head, "rev-17"));
    for (const providers of delta
      ? [""]
      : ["providers: [{id: pool, aliases: [shortcut]}]", "providers: [{id: pool}]", ""]) {
      writeFileSync(
        fx.assets,
        "preferences:\n  review:\n    cross_family_high_risk: false\n" + providers + "\n",
      );
      const receipt = join(fx.dir, "receipt");
      rmSync(receipt, { force: true });
      const written = runPy([...args, "--write-receipt", receipt], fx.repo, env);
      assert.equal(written.exitCode, 0, JSON.stringify(written));
      const seed = readFileSync(receipt);
      const consume = [...args, "--operation", "merge", "--receipt", receipt];
      const py = runPy(consume, fx.repo, env);
      assert.equal(py.exitCode, 0, JSON.stringify(py));
      const databases = () =>
        readdirSync(join(fx.dir, "state")).filter((name) => name.includes("lineage.db"));
      assert.deepEqual(databases(), []);
      writeFileSync(receipt, seed);
      assert.deepEqual(landCheckCmd(consume, { cwd: fx.repo, env }), { status: "handled", ...py });
      assert.deepEqual(databases(), []);
    }
  });
}
