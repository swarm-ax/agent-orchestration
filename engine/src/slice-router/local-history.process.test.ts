import assert from "node:assert/strict";
import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  cleanRow,
  makeRepoFixture,
  runPy,
} from "../commands/landing/node-compositor-fixture.test.ts";
import {
  makeBox,
  makeRepo,
  NOW,
  runPython,
} from "../commands/review/cra5a-fixtures.process.test.ts";
import { runNodePorted } from "./wire-node.ts";

async function native(argv: string[], cwd: string, env: Readonly<Record<string, string>>) {
  let stdout = "";
  let stderr = "";
  const exitCode = await runNodePorted(argv, {
    defaultEngine: "ts",
    allowPython: false,
    cwd,
    env: { ...env, AO_ALLOW_PYTHON: "0" },
    stdout: (text) => (stdout += text),
    stderr: (text) => (stderr += text),
    follow: new Map(),
    beforeRun: () => ({ status: "run", argv: [...argv], pythonPrefix: undefined }),
  });
  return { exitCode, stdout, stderr };
}

void test("a local PR cap counts both legacy and unverified local history like Python", async () => {
  const { cwd, base, head } = makeRepo();
  const { assets, tsLedger, env } = makeBox();
  const ref = "PR-7";
  const row = { ...cleanRow(ref, base, head, "prior"), repo: "widget" };
  const id = {
    version: 1,
    kind: "local",
    namespace: "widget",
    local_id: ref,
    external: "unverified",
  };
  const args = [
    "--ref",
    ref,
    "--cap",
    "--base",
    base,
    "--head",
    head,
    "--assets",
    assets,
    "--ledger",
    tsLedger,
    "--now",
    NOW,
  ];
  writeFileSync(assets, "preferences: {ledger: {repo_aliases: {old: widget}}}\n");
  for (const ref_identity of [undefined, id, { ...id, namespace: "old" }]) {
    const seed =
      JSON.stringify({ ...row, repo: ref_identity?.namespace ?? row.repo, ref_identity }) + "\n";
    writeFileSync(tsLedger, seed);
    const py = runPython(cwd, args, env);
    assert.ok(py.stdout.includes("1/3"));
    writeFileSync(tsLedger, seed);
    const ts = await native(["review-round", ...args], cwd, env);
    assert.deepEqual(ts, { exitCode: py.rc, stdout: py.stdout, stderr: "" });
  }
});

void test("a project override hiding findings retries with the canonical project", async (t) => {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n");
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const { repo, assets, env, base, head } = fx;
  const ledger = join(fx.dir, "ledger.jsonl");
  const ref = "EX-1";
  writeFileSync(assets, "preferences: {ledger: {repo_aliases: {old: demo, other: another}}}\n");
  const row = { ...cleanRow(ref, base, head, "prior"), result: "findings" };
  const seed = JSON.stringify(row) + "\n";
  const catalog = join(fx.dir, "custom catalog.yaml");
  const args = [
    "--repo",
    repo,
    "--ref",
    ref,
    "--repo-name",
    "other",
    "--risk",
    "low",
    "--assets",
    assets,
    "--ledger",
    ledger,
    "--catalog",
    catalog,
  ];
  for (const invocation of [args, args.slice(0, -2)]) {
    writeFileSync(ledger, seed);
    const py = runPy(invocation, repo, env);
    assert.ok(py.stdout.includes('--repo-name "$CANONICAL_PROJECT"'));
    writeFileSync(ledger, seed);
    assert.deepEqual(await native(["land-check", ...invocation], repo, env), py);
    assert.equal(readFileSync(ledger, "utf8"), seed);
  }
});

void test("a manual range requiring H4 defers without a false identity hold or a write", async (t) => {
  const fx = makeRepoFixture();
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const { repo, assets, env, base, head } = fx;
  const ledger = join(fx.dir, "ledger.jsonl");
  const ref = "EX-8";
  const seed = JSON.stringify({ ...cleanRow(ref, base, head, "prior"), repo: "recorded" }) + "\n";
  const args = [
    "--repo",
    repo,
    "--ref",
    ref,
    "--risk",
    "low",
    "--base",
    base,
    "--assets",
    assets,
    "--ledger",
    ledger,
  ];
  for (const invocation of [args, [...args, "--plan"]]) {
    writeFileSync(ledger, seed);
    const py = runPy(invocation, repo, env);
    assert.equal(py.exitCode, 0, py.stdout);
    writeFileSync(ledger, seed);
    const ts = await native(["land-check", ...invocation], repo, env);
    assert.equal(ts.exitCode, 1, ts.stdout);
    assert.equal(ts.stdout, "");
    assert.ok(ts.stderr.includes("unnamed landing range evidence"));
    assert.equal(readFileSync(ledger, "utf8"), seed);
  }
});

void test("numbered rows from another project defer before writing instead of assuming a collision", async () => {
  const { cwd } = makeRepo();
  const { assets, tsLedger, env } = makeBox();
  const prior = {
    event: "review-round",
    ref: "PR-9",
    repo: "other",
    run_id: "old",
    result: "findings",
  };
  const seed = JSON.stringify(prior) + "\n";
  const args = [
    "--ref",
    "PR-9",
    "--repo",
    "widget",
    "--run-id",
    "next",
    "--result",
    "findings",
    "--assets",
    assets,
    "--ledger",
    tsLedger,
    "--now",
    NOW,
  ];
  writeFileSync(tsLedger, seed);
  const py = runPython(cwd, args, env);
  assert.equal(py.rc, 0, py.stdout);
  writeFileSync(tsLedger, seed);
  const ts = await native(["review-round", ...args], cwd, env);
  assert.equal(ts.exitCode, 1, ts.stdout);
  assert.equal(ts.stdout, "");
  assert.ok(ts.stderr.includes("unported review history"), ts.stderr);
  assert.equal(readFileSync(tsLedger, "utf8"), seed);
});

void test("recording the same numbered review again preserves the original evidence", async () => {
  const { cwd, base, head } = makeRepo();
  const { assets, tsLedger, env } = makeBox();
  const args = [
    "--ref",
    "PR-7",
    "--run-id",
    "same",
    "--result",
    "clean",
    "--base",
    base,
    "--head",
    head,
    "--evidence",
    "tests:passed",
    "--assets",
    assets,
    "--ledger",
    tsLedger,
    "--now",
    NOW,
  ];
  const first = runPython(cwd, args, env);
  assert.equal(first.rc, 0, first.stdout);
  const prior = readFileSync(tsLedger);
  const py = runPython(cwd, args, env);
  assert.equal(py.rc, 0, py.stdout);
  assert.deepEqual(readFileSync(tsLedger), prior);
  const ts = await native(["review-round", ...args], cwd, env);
  assert.equal(ts.exitCode, 1);
  assert.ok(ts.stderr.includes("unported review history"));
  assert.deepEqual(readFileSync(tsLedger), prior);
});

void test("legacy local findings defer before a non-checkout write", async () => {
  const { box, assets, tsLedger, env } = makeBox();
  const row = {
    event: "review-round",
    ref: "PR-7",
    repo: "widget",
    run_id: "prior",
    result: "findings",
  };
  const seed = JSON.stringify(row) + "\n";
  const args = [
    "--repo",
    "widget",
    "--ref",
    "PR-7",
    "--run-id",
    "next",
    "--result",
    "findings",
    "--assets",
    assets,
    "--ledger",
    tsLedger,
    "--now",
    NOW,
  ];
  writeFileSync(tsLedger, seed);
  const py = runPython(box, args, env);
  assert.equal(py.rc, 0, py.stdout);
  writeFileSync(tsLedger, seed);
  const ts = await native(["review-round", ...args], box, env);
  assert.equal(ts.exitCode, 1, ts.stdout);
  assert.equal(ts.stdout, "");
  assert.ok(ts.stderr.includes("unported review history"), ts.stderr);
  assert.equal(readFileSync(tsLedger, "utf8"), seed);
});

for (const declared of [true, false]) {
  void test(
    "manual conflict keeps authoritative projects only, declared=" + String(declared),
    async (t) => {
      const fx = makeRepoFixture(declared ? "## Orchestration\n- Repo-name: demo\n" : undefined);
      t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
      const { repo, assets, env, base, head } = fx;
      const ledger = join(fx.dir, "ledger.jsonl");
      const ref = "EX-1";
      const args = [
        "--repo",
        repo,
        "--ref",
        ref,
        "--repo-name",
        "other",
        "--risk",
        "low",
        "--assets",
        assets,
        "--ledger",
        "../ledger.jsonl",
      ];
      for (const result of ["clean", "design-gap", "findings"]) {
        const invocation = result === "findings" && declared ? [...args, "--plan"] : args;
        const seed = JSON.stringify({ ...cleanRow(ref, base, head, "one"), result }) + "\n";
        writeFileSync(ledger, seed);
        const py = runPy(invocation, repo, env);
        assert.equal(py.stdout.includes("verified projects:"), declared, py.stdout);
        assert.ok(py.stdout.includes("--ledger ../ledger.jsonl"), py.stdout);
        assert.equal(py.exitCode, invocation.includes("--plan") ? 0 : 3, py.stdout);
        writeFileSync(ledger, seed);
        const ts = await native(["land-check", ...invocation], repo, env);
        if (declared) assert.deepEqual(ts, py);
        else {
          assert.equal(ts.exitCode, 1);
          assert.ok(ts.stderr.includes("unported review history"));
          assert.equal(ts.stdout, "");
        }
        assert.equal(readFileSync(ledger, "utf8"), seed);
      }
    },
  );
}

void test("spent and capped conflicts defer before recording a gate", async (t) => {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n");
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const { repo, assets, env, base, head } = fx;
  const ledger = join(fx.dir, "ledger.jsonl");
  const ref = "EX-1";
  const args = [
    "--repo",
    repo,
    "--ref",
    ref,
    "--repo-name",
    "other",
    "--risk",
    "low",
    "--assets",
    assets,
    "--ledger",
    ledger,
  ];
  const round = { ...cleanRow(ref, base, head, "one"), result: "findings" };
  for (const rows of [
    [{ ...round, cap_decision: "final-review" }],
    [{ ...round, cap_decision: "close-and-redesign" }],
    [round, { ...round, event: "review-cap", decision: "final-review" }],
    [round, { ...round, repo: "other", event: "review-cap", decision: "final-review" }],
    [
      round,
      { ...round, repo: "other", run_id: "two" },
      { ...round, repo: "other", run_id: "three" },
    ],
    [round],
  ]) {
    if (rows.length === 1 && rows[0] === round)
      writeFileSync(assets, "preferences: {review: {max_rounds: 1}}\n");
    const seed = rows.map((r) => JSON.stringify(r) + "\n").join("");
    writeFileSync(ledger, seed);
    const py = runPy(args, repo, env);
    assert.ok(py.stdout.includes("review-round --cap"), py.stdout);
    writeFileSync(ledger, seed);
    const ts = await native(["land-check", ...args], repo, env);
    assert.equal(ts.exitCode, 1, ts.stdout);
    assert.ok(ts.stderr.includes("unported review history"), ts.stderr);
    assert.equal(readFileSync(ledger, "utf8"), seed);
  }
});

void test("legacy and aliased PR claim writes defer before losing Python shadow metadata", async () => {
  const { cwd, base, head } = makeRepo();
  const { assets, tsLedger, env } = makeBox(
    "preferences: {ledger: {repo_aliases: {old: widget}}}\n",
  );
  const ref = "PR-7";
  const args = [
    "--ref",
    ref,
    "--run-id",
    "next",
    "--result",
    "findings",
    "--base",
    base,
    "--head",
    head,
    "--evidence",
    "tests:passed",
    "--assets",
    assets,
    "--ledger",
    tsLedger,
    "--now",
    NOW,
  ];
  for (const repo of ["widget", "old"]) {
    const ref_identity =
      repo === "old"
        ? { version: 1, kind: "local", namespace: repo, local_id: ref, external: "unverified" }
        : undefined;
    const seed =
      JSON.stringify({ ...cleanRow(ref, base, head, "prior"), repo, ref_identity }) + "\n";
    writeFileSync(tsLedger, seed);
    const py = runPython(cwd, args, env);
    assert.equal(py.rc, 0, py.stdout);
    assert.ok(py.stdout.includes("shadow=unresolved"), py.stdout);
    assert.ok(readFileSync(tsLedger, "utf8").includes('"ref_shadow"'));
    writeFileSync(tsLedger, seed);
    const ts = await native(["review-round", ...args], cwd, env);
    assert.equal(ts.exitCode, 1, ts.stdout);
    assert.ok(ts.stderr.includes("unported review history"), ts.stderr);
    assert.equal(readFileSync(tsLedger, "utf8"), seed);
  }
});

void test("a basename and absent commits cannot establish a local project", async (t) => {
  const fx = makeRepoFixture();
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const { repo, assets, env } = fx;
  const ledger = join(fx.dir, "ledger.jsonl");
  const ref = "EX-1";
  const seed = JSON.stringify(cleanRow(ref, "a".repeat(40), "b".repeat(40), "one")) + "\n";
  const args = [
    "--repo",
    repo,
    "--ref",
    ref,
    "--repo-name",
    "other",
    "--risk",
    "low",
    "--assets",
    assets,
    "--ledger",
    ledger,
  ];
  writeFileSync(ledger, seed);
  const py = runPy(args, repo, env);
  assert.ok(!py.stdout.includes("$CANONICAL_PROJECT"), py.stdout);
  writeFileSync(ledger, seed);
  const ts = await native(["land-check", ...args], repo, env);
  assert.equal(ts.exitCode, 1, ts.stdout);
  assert.equal(ts.stdout, "");
  assert.ok(ts.stderr.includes("unported review history"), ts.stderr);
  assert.equal(readFileSync(ledger, "utf8"), seed);
});

void test("repeated PR claims need shadow metadata even without an advisory", async () => {
  const { cwd, base, head } = makeRepo();
  const { assets, tsLedger, env } = makeBox(
    "preferences: {review: {max_rounds: 1, on_cap: final-review}}\n",
  );
  const ref = "PR-7";
  const repo = "widget";
  const id = { version: 1, kind: "local", namespace: repo, local_id: ref, external: "unverified" };
  const seed =
    JSON.stringify({
      ...cleanRow(ref, base, head, "prior"),
      repo,
      ref_identity: id,
      result: "findings",
    }) + "\n";
  for (const cap of [false, true]) {
    if (!cap) writeFileSync(assets, "preferences: {review: {max_rounds: 3}}\n");
    else writeFileSync(assets, "preferences: {review: {max_rounds: 1, on_cap: final-review}}\n");
    const flags = cap
      ? ["--cap"]
      : ["--run-id", "next", "--result", "findings", "--evidence", "tests:passed"];
    const args = [
      "--ref",
      ref,
      ...flags,
      "--base",
      base,
      "--head",
      head,
      "--assets",
      assets,
      "--ledger",
      tsLedger,
      "--now",
      NOW,
    ];
    writeFileSync(tsLedger, seed);
    const py = runPython(cwd, args, env);
    assert.equal(py.rc, 0, py.stdout);
    assert.ok(!py.stdout.includes("shadow=unresolved"), py.stdout);
    const written = readFileSync(tsLedger, "utf8").slice(seed.length);
    assert.ok(written.includes('"ref_shadow"'), written);
    assert.ok(written.includes(cap ? "review-cap" : "review-round"), written);
    writeFileSync(tsLedger, seed);
    const ts = await native(["review-round", ...args], cwd, env);
    assert.equal(ts.exitCode, 1, ts.stdout);
    assert.ok(ts.stderr.includes("unported review history"), ts.stderr);
    assert.equal(readFileSync(tsLedger, "utf8"), seed);
  }
});

for (const event of ["select", "implementation", "complete", "self-review", "review-cap"]) {
  void test("numbered history preserves shadow evidence after " + event, async () => {
    const { cwd, base, head } = makeRepo();
    const { assets, tsLedger, env } = makeBox();
    const ref = "PR-7";
    const cap = event === "review-cap";
    const prior = {
      event,
      ref,
      repo: "widget",
      run_id: "prior",
      base,
      head,
      ...(cap
        ? {
            decision: "final-review",
            ref_identity: {
              version: 1,
              kind: "local",
              namespace: "widget",
              local_id: ref,
              external: "unverified",
            },
          }
        : { role: "implementer" }),
    };
    const seed = JSON.stringify(prior) + "\n";
    const flags = cap
      ? ["--cap", "--close-and-redesign"]
      : ["--run-id", "first", "--result", "findings", "--evidence", "tests:passed"];
    const args = [
      "--ref",
      ref,
      ...flags,
      "--base",
      base,
      "--head",
      head,
      "--assets",
      assets,
      "--ledger",
      tsLedger,
      "--now",
      NOW,
    ];
    writeFileSync(tsLedger, seed);
    const py = runPython(cwd, args, env);
    assert.equal(py.rc, 0, py.stdout);
    const written = readFileSync(tsLedger, "utf8").slice(seed.length);
    assert.ok(written.includes('"ref_shadow"'), py.stdout + written);
    writeFileSync(tsLedger, seed);
    const ts = await native(["review-round", ...args], cwd, env);
    assert.equal(ts.exitCode, 1, ts.stdout);
    assert.equal(ts.stdout, "");
    assert.ok(ts.stderr.includes("unported review history"), ts.stderr);
    assert.equal(readFileSync(tsLedger, "utf8"), seed);
  });
}

for (const source of ["header", "origin"]) {
  void test(`a malformed second row holds before the numbered cap advisory with repo from ${source}`, async () => {
    const { cwd, base, head } = makeRepo();
    if (source === "origin") writeFileSync(join(cwd, "AGENTS.md"), "## Orchestration\n");
    const { assets, tsLedger, env } = makeBox();
    const ref = "PR-7";
    const row = { ...cleanRow(ref, base, head, "prior"), repo: "widget" };
    const seed = JSON.stringify(row) + "\n{bad json\n";
    const args = ["--cap", "--ref", ref, "--assets", assets, "--ledger", tsLedger, "--now", NOW];
    writeFileSync(tsLedger, seed);
    const py = runPython(cwd, args, env);
    assert.equal(py.rc, 3, py.stdout);
    assert.ok(
      py.stdout.startsWith("action: hold review; repair malformed review ledger row"),
      py.stdout,
    );
    writeFileSync(tsLedger, seed);
    const ts = await native(["review-round", ...args], cwd, env);
    assert.deepEqual(ts, { exitCode: py.rc, stdout: py.stdout, stderr: "" });
    assert.equal(readFileSync(tsLedger, "utf8"), seed);
  });
}

const lockAction = "action: restore ledger access before recording the review round";
for (const [scenario, message, adjudicated, mode] of [
  ["missing items", "restore the original review items", true, 0],
  ["malformed event", "restore malformed adjudication evidence", true, 0],
  ["receipt flags", "action: run ", true, 0],
  ["unsafe lock", lockAction, false, 0o644],
  ["corrupt lock", lockAction, false, 0o600],
  ["unsafe lock before attach", lockAction, true, 0o644],
  ["corrupt lock before attach", lockAction, true, 0o600],
] as const) {
  void test(`legacy PR cap advisory respects lock and history ordering for ${scenario}`, async () => {
    const { cwd, base, head } = makeRepo();
    const { assets, tsLedger, env } = makeBox();
    const ref = "PR-7";
    const row = { ...cleanRow(ref, base, head, "prior"), repo: "widget" };
    const seed =
      JSON.stringify(adjudicated ? { ...row, adjudication_ids: ["a1"] } : row) +
      "\n" +
      (scenario === "malformed event" ? '{"event":"ReviewFindingAdjudicated","data":{}}\n' : "");
    const args = ["--cap", "--ref", ref, "--assets", assets, "--ledger", tsLedger, "--now", NOW];
    if (scenario === "receipt flags") args.push("--result", "clean");
    const reset = () => {
      writeFileSync(tsLedger, seed);
      if (mode === 0) return;
      const lock = tsLedger + ".reviews.lock.sqlite";
      writeFileSync(lock, mode === 0o644 ? "" : "not a database");
      chmodSync(lock, mode);
    };
    reset();
    const py = runPython(cwd, args, env);
    assert.equal(py.rc, 1, py.stdout);
    assert.equal(
      py.stdout.includes("advisory:"),
      mode === 0 && scenario !== "receipt flags",
      py.stdout,
    );
    assert.ok(py.stdout.includes(message), py.stdout);
    reset();
    const ts = await native(["review-round", ...args], cwd, env);
    assert.deepEqual(ts, { exitCode: py.rc, stdout: py.stdout, stderr: "" });
    assert.equal(readFileSync(tsLedger, "utf8"), seed);
  });
}
