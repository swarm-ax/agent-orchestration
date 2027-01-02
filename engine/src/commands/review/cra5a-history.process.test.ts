import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  pinUuid,
  ALIAS_CANON,
  NOW,
  TEMP,
  makeBox,
  makeRepo,
  runPython,
  gitSubcommand,
} from "./cra5a-fixtures.process.test.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";
void test("(a) #2104 case 1: URL ref with pending github.com/o/r#7 cap decision matches Python", (t) => {
  pinUuid(t);
  const { cwd } = makeRepo();
  const seed = JSON.stringify({
    event: "review-cap",
    repo: "widget",
    ref: "github.com/acme/widget#7",
    decision: "final-review",
    worker_run: "w1",
    ts: "2026-12-26T09:00:00Z",
  });
  const { env, assets, tsLedger } = makeBox("", `${seed}\n`);
  const args = [
    "--ref",
    "https://github.com/acme/widget/pull/7",
    "--self",
    "--run-id",
    "r1",
    "--now",
    NOW,
    "--repo-dir",
    cwd,
    "--assets",
    assets,
    "--ledger",
    tsLedger,
  ];
  const py = runPython(cwd, args, env);
  const expected = readFileSync(tsLedger, "utf8");
  writeFileSync(tsLedger, `${seed}\n`);
  const cli = runReviewRoundCommand(args, { cwd, env, home: env.HOME });
  assert.equal(cli.status, "handled", `expected handled on (a), got ${JSON.stringify(cli)}`);
  assert.equal(cli.exitCode, py.rc);
  assert.equal(cli.stdout, py.stdout);
  assert.equal(readFileSync(tsLedger, "utf8"), expected);
});

void test("(b) #2104 case 2: legacy numbered identity still defers with 0 git spawns and 0 writes", () => {
  const { cwd, base, head } = makeRepo();
  const seed = JSON.stringify({
    event: "review-cap",
    repo: "widget",
    ref: "PR-7",
    decision: "final-review",
    worker_run: "w1",
    base,
    head,
    ts: "2026-12-26T09:00:00Z",
  });
  const { env, assets, tsLedger, gitCalls } = makeBox("", `${seed}\n`);
  const before = readFileSync(tsLedger, "utf8");
  const cli = runReviewRoundCommand(
    [
      "--ref",
      "PR-7",
      "--run-id",
      "w1",
      "--result",
      "clean",
      "--evidence",
      "ev",
      "--base",
      base,
      "--head",
      head,
      "--now",
      NOW,
      "--repo-dir",
      cwd,
      "--assets",
      assets,
      "--ledger",
      tsLedger,
    ],
    { cwd, env, home: env.HOME },
  );
  assert.equal(cli.status, "defer", `expected defer on (b), got ${JSON.stringify(cli)}`);
  assert.equal(cli.reason, "unported review history");
  assert.deepEqual(gitCalls(), [], `expected 0 git spawns on (b), got ${gitCalls().join(" | ")}`);
  assert.equal(readFileSync(tsLedger, "utf8"), before);
});

void test("(e) shallow and info/grafts defer with 0 git spawns; plain checkout matches Python", () => {
  const { cwd, base, head } = makeRepo();
  const argvBase = [
    "--ref",
    "github.com/acme/widget#42",
    "--self",
    "--run-id",
    "r1",
    "--now",
    NOW,
    "--repo-dir",
    cwd,
  ];
  writeFileSync(join(cwd, ".git/shallow"), `${base}\n`);
  {
    const { env, assets, tsLedger, gitCalls } = makeBox();
    const shallow = runReviewRoundCommand([...argvBase, "--assets", assets, "--ledger", tsLedger], {
      cwd,
      env,
      home: env.HOME,
    });
    assert.equal(shallow.status, "defer", `expected shallow defer, got ${JSON.stringify(shallow)}`);
    assert.equal(shallow.reason, "unsupported or changed Git checkout");
    assert.deepEqual(gitCalls(), [], `expected 0 git spawns on shallow: ${gitCalls().join(" | ")}`);
  }
  rmSync(join(cwd, ".git/shallow"));
  mkdirSync(join(cwd, ".git/info"), { recursive: true });
  writeFileSync(join(cwd, ".git/info/grafts"), `${head} ${base}\n`);
  {
    const { env, assets, tsLedger, gitCalls } = makeBox();
    const grafts = runReviewRoundCommand([...argvBase, "--assets", assets, "--ledger", tsLedger], {
      cwd,
      env,
      home: env.HOME,
    });
    assert.equal(grafts.status, "defer", `expected grafts defer, got ${JSON.stringify(grafts)}`);
    assert.equal(grafts.reason, "unsupported or changed Git checkout");
    assert.deepEqual(gitCalls(), [], `expected 0 git spawns on grafts: ${gitCalls().join(" | ")}`);
  }
  rmSync(join(cwd, ".git/info/grafts"));
  const { env, assets, pyLedger, tsLedger } = makeBox();
  const py = runPython(cwd, [...argvBase, "--assets", assets, "--ledger", pyLedger], env);
  const plain = runReviewRoundCommand([...argvBase, "--assets", assets, "--ledger", tsLedger], {
    cwd,
    env,
    home: env.HOME,
  });
  assert.equal(
    plain.status,
    "handled",
    `expected plain checkout handled, got ${JSON.stringify(plain)}`,
  );
  assert.equal(plain.exitCode, py.rc);
  assert.equal(plain.stdout.replaceAll(tsLedger, "<L>"), py.stdout.replaceAll(pyLedger, "<L>"));
});

void test("(d) #2129: --resolves amendment under post_cap_fix_review: once matches Python", (t) => {
  pinUuid(t);
  const { cwd, base, head } = makeRepo();
  const seed = [
    JSON.stringify({
      event: "review-round",
      role: "reviewer",
      repo: "widget",
      ref: "feat-7",
      run_id: "rev-1",
      result: "findings",
      finding_classes: { security: 1 },
      dirty: false,
      base,
      head,
      evidence: ["e1"],
      ts: "2026-12-26T09:00:00Z",
    }),
    JSON.stringify({
      event: "review-round",
      role: "reviewer",
      repo: "widget",
      ref: "feat-7",
      run_id: "rev-2",
      result: "clean",
      dirty: false,
      base,
      head,
      evidence: ["e2"],
      ts: "2026-12-26T09:30:00Z",
    }),
  ].join("\n");
  const { env, assets, pyLedger, tsLedger } = makeBox(
    "preferences:\n  review:\n    post_cap_fix_review: once\n",
    `${seed}\n`,
  );
  const baseArgs = [
    "--ref",
    "feat-7",
    "--run-id",
    "rev-2",
    "--result",
    "clean",
    "--base",
    base,
    "--head",
    head,
    "--evidence",
    "e2",
    "--resolves",
    "rev-1",
    "--now",
    NOW,
    "--repo-dir",
    cwd,
    "--assets",
    assets,
  ];
  const py = runPython(cwd, [...baseArgs, "--ledger", pyLedger], env);
  const cli = runReviewRoundCommand([...baseArgs, "--ledger", tsLedger], {
    cwd,
    env,
    home: env.HOME,
  });
  assert.equal(py.rc, 0, py.stdout);
  assert.equal(cli.status, "handled", `expected handled on (d), got ${JSON.stringify(cli)}`);
  assert.equal(cli.exitCode, 0, cli.stdout);
  assert.equal(cli.stdout.replaceAll(tsLedger, "<L>"), py.stdout.replaceAll(pyLedger, "<L>"));
  assert.deepEqual(readFileSync(tsLedger), readFileSync(pyLedger));
  const rows = readFileSync(tsLedger, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[2]?.resolves_added, ["rev-1"]);
});
const canonical = "github.com/acme/widget#42";
const prior = JSON.stringify({
  event: "review-round",
  repo: "elsewhere",
  ref: "other",
  run_id: "old",
  result: "clean",
});
function argsFor(cwd: string, ref: string, assets: string, ledger: string) {
  return [
    "--ref",
    ref,
    "--self",
    "--run-id",
    "r1",
    "--now",
    NOW,
    "--repo-dir",
    cwd,
    "--assets",
    assets,
    "--ledger",
    ledger,
  ];
}
void test("ID11a: symlink checkout preserves complete LF ledger bytes", (t) => {
  const { cwd } = makeRepo();
  const link = join(TEMP, "repo-link");
  symlinkSync(cwd, link);
  pinUuid(t);
  for (const ref of [canonical, "https://github.com/acme/widget/pull/42"]) {
    for (const seed of ["", prior + "\n"]) {
      const { env, assets, tsLedger } = makeBox(ALIAS_CANON, seed);
      const args = argsFor(link, ref, assets, tsLedger);
      const py = runPython(link, args, env);
      const expected = readFileSync(tsLedger);
      assert.equal(py.rc, 0);
      assert.ok(expected.length > seed.length);
      writeFileSync(tsLedger, seed);
      const result = runReviewRoundCommand(args, { cwd: link, env });
      assert.equal(result.status, "handled", JSON.stringify(result));
      assert.equal(result.exitCode, 0);
      assert.equal(result.stdout, py.stdout);
      assert.deepEqual(readFileSync(tsLedger), expected);
    }
  }
});
void test("ID11b: BOM with LF holds before Git", () => {
  const { cwd } = makeRepo();
  for (const seed of ["\ufeff\n", "\ufeff" + prior + "\n"]) {
    const { env, assets, tsLedger, gitCalls } = makeBox(ALIAS_CANON, seed);
    const args = argsFor(cwd, canonical, assets, tsLedger);
    const py = runPython(cwd, args, env);
    assert.equal(py.rc, 3);
    const before = gitCalls();
    const result = runReviewRoundCommand(args, { cwd, env });
    assert.equal(result.status, "handled");
    assert.equal(result.exitCode, 3);
    assert.equal(result.stdout, py.stdout);
    assert.deepEqual(gitCalls(), before);
    assert.equal(readFileSync(tsLedger, "utf8"), seed);
  }
});
void test("BOM ledger matches Python target inspection warnings and hold natively", () => {
  const { cwd, git, base, head } = makeRepo();
  git("remote", "remove", "origin");
  for (const seed of ["\ufeff\n", '\ufeff{"event":"usage"}\n']) {
    const { env, assets, tsLedger } = makeBox("", seed);
    const args = [
      "--ref",
      "PR-1",
      "--result",
      "clean",
      "--run-id",
      "r9",
      "--base",
      base,
      "--head",
      head,
      "--evidence",
      "ev1",
      "--repo-dir",
      cwd,
      "--assets",
      assets,
      "--ledger",
      tsLedger,
      "--now",
      NOW,
    ];
    const py = runPython(cwd, args, env);
    assert.equal(py.rc, 3, py.stdout);
    assert.ok(py.stdout.startsWith("warning: target unknown:"), py.stdout);
    assert.ok(
      py.stdout.includes("\naction: hold review; repair malformed review ledger row"),
      py.stdout,
    );
    assert.deepEqual(runReviewRoundCommand(args, { cwd, env }), {
      status: "handled",
      exitCode: py.rc,
      stdout: py.stdout,
      stderr: py.stderr,
    });
    assert.equal(readFileSync(tsLedger, "utf8"), seed);
  }
});
void test("ID11c: CRLF folds before reading a row or a BOM", (t) => {
  pinUuid(t);
  const { cwd } = makeRepo();
  for (const seed of ["\ufeff\r\n", prior + "\r\n"]) {
    const { env, assets, tsLedger } = makeBox(ALIAS_CANON, seed);
    const args = argsFor(cwd, canonical, assets, tsLedger);
    const py = runPython(cwd, args, env);
    const bytes = readFileSync(tsLedger);
    writeFileSync(tsLedger, seed);
    const result = runReviewRoundCommand(args, { cwd, env: { ...env, AO_ALLOW_PYTHON: "0" } });
    assert.equal(result.status, "handled", JSON.stringify(result));
    assert.equal(result.exitCode, py.rc);
    assert.equal(result.stdout, py.stdout);
    assert.deepEqual(readFileSync(tsLedger), bytes);
  }
});

void test("same spelling repeats through aliases, empty transfer map and UTF-8 remote names", (t) => {
  pinUuid(t);
  const { cwd, git } = makeRepo();
  git("remote", "rename", "origin", "upstream-\ufffd");
  for (const ref of [canonical, "https://github.com/acme/widget/pull/42"]) {
    const { env, assets, tsLedger, gitCalls } = makeBox(
      ALIAS_CANON + "  review:\n    repo_transfers: {}\n",
    );
    const args = argsFor(cwd, ref, assets, tsLedger);
    assert.equal(runPython(cwd, args, env).rc, 0);
    const seed = readFileSync(tsLedger);
    const repeat = args.map((x) => (x === "r1" ? "r2" : x));
    const py = runPython(cwd, repeat, env);
    const expected = readFileSync(tsLedger, "utf8");
    writeFileSync(tsLedger, seed);
    const before = gitCalls().length;
    const result = runReviewRoundCommand(repeat, { cwd, env });
    assert.equal(result.status, "handled", JSON.stringify(result));
    assert.equal(result.exitCode, py.rc);
    assert.equal(result.stdout, py.stdout);
    const actual = readFileSync(tsLedger, "utf8");
    assert.equal(actual, expected);
    assert.equal(
      gitCalls()
        .slice(before)
        .map(gitSubcommand)
        .filter((x) => x === "remote").length,
      1,
    );
  }
});
void test("unmatched fetch is unverified and malformed remote names defer", (t) => {
  pinUuid(t);
  const { cwd, git } = makeRepo();
  const { env, assets, tsLedger } = makeBox();
  const config = join(cwd, ".git", "config");
  git("remote", "set-url", "origin", "https://github.com/acme/other.git");
  const run = () => runReviewRoundCommand(argsFor(cwd, canonical, assets, tsLedger), { cwd, env });
  const py = runPython(cwd, argsFor(cwd, canonical, assets, tsLedger), env);
  const pyRow = JSON.parse(readFileSync(tsLedger, "utf8").trim()) as Record<string, unknown>;
  assert.equal((pyRow.ref_identity as Record<string, unknown>).kind, "unverified");
  writeFileSync(tsLedger, "");
  const result = run();
  // #3391: an unmatched fetch leaves the ref unverified, so native review-round holds before writing.
  assert.equal(result.status, "handled");
  assert.equal(py.rc, 0);
  assert.equal(result.exitCode, 3);
  assert.equal(result.stderr, "");
  assert.ok(result.stdout.includes("names no verified repository"), result.stdout);
  assert.equal(readFileSync(tsLedger, "utf8"), "");
  writeFileSync(tsLedger, "");
  git("remote", "set-url", "origin", "https://github.com/acme/widget.git");
  writeFileSync(
    config,
    Buffer.from(readFileSync(config, "latin1").replaceAll("origin", "r\xe9"), "latin1"),
  );
  assert.equal(run().status, "defer");
  assert.equal(readFileSync(tsLedger, "utf8"), "");
});

void test("a bound final-review worker reaches the turn checks for a local identity", (t) => {
  pinUuid(t);
  const { cwd, base, head } = makeRepo();
  const seed =
    JSON.stringify({
      event: "review-cap",
      repo: "widget",
      ref: "topic",
      decision: "final-review",
      worker_run: "w1",
      base,
      head,
      ts: "2026-12-26T09:00:00Z",
    }) + "\n";
  const { env, assets, tsLedger } = makeBox("", seed);
  const args = [
    "--ref",
    "topic",
    "--run-id",
    "w1",
    "--result",
    "clean",
    "--evidence",
    "ev",
    "--base",
    base,
    "--head",
    head,
    "--repo-dir",
    cwd,
    "--assets",
    assets,
    "--ledger",
    tsLedger,
    "--now",
    NOW,
  ];
  const py = runPython(cwd, args, env);
  const expected = readFileSync(tsLedger);
  writeFileSync(tsLedger, seed);
  const result = runReviewRoundCommand(args, { cwd, env: { ...env, AO_ALLOW_PYTHON: "0" } });
  assert.equal(result.status, "handled", JSON.stringify({ result, py }));
  assert.equal(result.exitCode, py.rc);
  assert.equal(result.stdout, py.stdout);
  assert.deepEqual(readFileSync(tsLedger), expected);
});
