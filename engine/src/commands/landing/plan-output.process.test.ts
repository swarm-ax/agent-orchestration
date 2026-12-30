// Differential parity tests for `land-check --plan` (Wave 6 G2, Part of #617).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { landCheckCmd, nodeCompositorPorts } from "./entry-p9b.ts";
import { appendRow, cleanRow, git, makeRepoFixture } from "./node-compositor-fixture.test.ts";
import { nodeCheckoutGit } from "./node-facts.ts";
import { planDiscovery } from "./plan-discovery.ts";

const cli = new URL("../../cli.ts", import.meta.url).pathname;
const POLICY = "## Orchestration\n- Repo-name: demo\n- Land: squash merge\n";
const LOCK_NAMES = ["reviews.lock.sqlite", "gates.json.lock.sqlite", "gates.json"];

function snapshot(dir: string): readonly (readonly [string, string])[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .sort()
    .map((name) => [name, readFileSync(join(dir, name), "utf8")] as const);
}

function assertNoLocks(dir: string, label: string): void {
  const found = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((name) =>
    LOCK_NAMES.some((bad) => name.includes(bad)),
  );
  assert.deepEqual(found, [], `${label}: unexpected lock/gate files: ${found.join(", ")}`);
}

function fixture(t: TestContext, policyMd: string | undefined = POLICY) {
  const fx = makeRepoFixture(policyMd);
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const { dir, repo, base, head, assets } = fx;
  const [bin, work] = [join(dir, "bin"), join(dir, "work")];
  mkdirSync(bin);
  mkdirSync(work);
  const seen = join(dir, "handoff.txt");
  const python = spawnSync("python3", ["-c", "import sys; print(sys.executable)"], {
    encoding: "utf8",
    env: fx.env,
  }).stdout.trim();
  const shim = `#!/bin/sh\n[ -e '${seen}' ] || echo handoff > '${seen}'\nexec '${python}' "$@"\n`;
  writeFileSync(join(bin, "python3"), shim);
  chmodSync(join(bin, "python3"), 0o755);
  const ledger = join(work, "ledger.jsonl");
  const env = {
    ...fx.env,
    AO_ENGINE_SHADOW: "0",
    AO_NO_DAEMON: "1",
    LANG: "C.UTF-8",
    XDG_STATE_HOME: join(work, "state"),
    XDG_CONFIG_HOME: join(work, "config"),
  };
  const baseArgs = (ref = "item-7", extra: readonly string[] = []) => [
    "land-check",
    "--plan",
    "--ref",
    ref,
    "--risk",
    "low",
    "--repo",
    repo,
    "--ledger",
    ledger,
    "--assets",
    assets,
    ...extra,
  ];
  const run = (mode: "ts" | "python", argv: readonly string[]) => {
    rmSync(seen, { force: true });
    const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...argv], {
      cwd: repo,
      encoding: "utf8",
      input: "",
      timeout: 40_000,
      env: { ...env, AO_ENGINE: mode, PATH: `${bin}:${fx.env["PATH"] ?? ""}` },
    });
    return { exitCode: status, stdout, stderr, handedOff: existsSync(seen) };
  };
  const direct = (argv: readonly string[]) => landCheckCmd(argv, { cwd: repo, env });
  const resetWork = () => {
    rmSync(work, { recursive: true, force: true });
    mkdirSync(work);
    writeFileSync(ledger, "");
  };
  return { dir, repo, base, head, assets, work, ledger, env, baseArgs, run, direct, resetWork };
}

function assertPlanParity(
  fx: ReturnType<typeof fixture>,
  label: string,
  argv: readonly string[],
  expectedCode: number,
  needle: string,
): void {
  const before = snapshot(fx.work);
  const d = fx.direct(argv);
  assert.equal(d.status, "handled", `${label}: ${JSON.stringify(d)}`);
  assert.deepEqual(snapshot(fx.work), before, `${label}: direct call mutated work dir`);
  assertNoLocks(fx.work, `${label} direct`);

  const ts = fx.run("ts", argv);
  assert.equal(ts.handedOff, false, `${label}: TS fell back to Python`);
  assert.deepEqual(snapshot(fx.work), before, `${label}: TS mutated work dir`);
  assertNoLocks(fx.work, `${label} ts`);

  const py = fx.run("python", argv);
  assert.deepEqual(
    { exitCode: ts.exitCode, stdout: ts.stdout, stderr: ts.stderr },
    { exitCode: py.exitCode, stdout: py.stdout, stderr: py.stderr },
    `${label}: TS != Python`,
  );
  assert.deepEqual(d, {
    status: "handled",
    exitCode: py.exitCode,
    stdout: py.stdout,
    stderr: py.stderr,
  });
  assert.equal(py.exitCode, expectedCode, `${label}: ${py.stdout}${py.stderr}`);
  assert.ok(py.stdout.includes(needle), `${label}: missing "${needle}" in:\n${py.stdout}`);
  assert.deepEqual(snapshot(fx.work), before, `${label}: Python mutated work dir`);
}

void test("land-check --plan covers an already-reviewed range with zero writes", (t) => {
  const fx = fixture(t);
  fx.resetWork();
  appendRow(fx.ledger, cleanRow("item-7", fx.base, fx.head, "r-clean"));
  assertPlanParity(
    fx,
    "covered",
    fx.baseArgs("item-7", ["--base", fx.base, "--head", fx.head]),
    0,
    "to verify landing",
  );
});

void test("land-check --plan plans an unreviewed range with and without --base/--head", (t) => {
  const fx = fixture(t);
  fx.resetWork();
  assertPlanParity(
    fx,
    "unreviewed explicit",
    fx.baseArgs("item-7", ["--base", fx.base, "--head", fx.head]),
    0,
    "review plan:\n1. orch.py review-round",
  );
  assertPlanParity(
    fx,
    "unreviewed implicit",
    fx.baseArgs("item-7"),
    0,
    "follow the numbered review plan",
  );
});

void test("land-check --plan holds cleanly when target tip cannot be determined", (t) => {
  const fx = fixture(t, undefined);
  git(fx.repo, ["remote", "remove", "origin"]);
  fx.resetWork();
  assertPlanParity(
    fx,
    "missing-origin",
    fx.baseArgs("item-7", ["--base", fx.base, "--head", fx.head]),
    1,
    "add an origin remote",
  );
});

for (const [label, extra, code, needle] of [
  [
    "--operation merge",
    ["--operation", "merge"],
    1,
    "rerun land-check --plan with preflight arguments",
  ],
  ["--receipt", ["--receipt", "r.json"], 1, "rerun land-check --plan with preflight arguments"],
  [
    "--clear-followup",
    ["--clear-followup", "fu-1"],
    1,
    "rerun land-check --plan with preflight arguments",
  ],
  ["--entry", ["--entry", "e-1"], 1, "rerun land-check --plan with preflight arguments"],
  [
    "--write-receipt alone",
    ["--write-receipt", "r.json"],
    1,
    "pass --target and --adapter or --forge-state with --write-receipt",
  ],
] as const) {
  void test(`land-check --plan rejects incompatible flag ${label}`, (t) => {
    const fx = fixture(t);
    fx.resetWork();
    assertPlanParity(fx, label, fx.baseArgs("item-7", extra), code, needle);
  });
}

void test("land-check --plan plans findings recovery and dirty checkout", (t) => {
  const fx = fixture(t);
  fx.resetWork();
  appendRow(fx.ledger, {
    ...cleanRow("item-7", fx.base, fx.head, "r-find"),
    result: "findings",
    finding_classes: { bug: 1 },
  });
  assertPlanParity(
    fx,
    "findings",
    fx.baseArgs("item-7", ["--base", fx.base, "--head", fx.head]),
    0,
    "review plan:\n1. orch.py review-round",
  );

  fx.resetWork();
  writeFileSync(join(fx.repo, "feat.txt"), "dirty edit\n");
  assertPlanParity(
    fx,
    "dirty",
    fx.baseArgs("item-7", ["--base", fx.base, "--head", fx.head]),
    0,
    `review ${fx.base}..${fx.head} from a clean checkout`,
  );
});

void test("land-check --plan handles reversed range and stale base update plans", (t) => {
  const fx = fixture(t);
  fx.resetWork();
  assertPlanParity(
    fx,
    "reversed",
    fx.baseArgs("item-7", ["--base", fx.head, "--head", fx.base]),
    1,
    "head already in target main of origin",
  );

  // Advance origin/main beyond feat so target tip is no longer an ancestor of HEAD.
  git(fx.repo, ["checkout", "main"]);
  writeFileSync(join(fx.repo, "main.txt"), "upstream\n");
  git(fx.repo, ["add", "main.txt"]);
  git(fx.repo, ["commit", "-m", "upstream"]);
  const tip = git(fx.repo, ["rev-parse", "HEAD"]);
  git(fx.repo, ["update-ref", "refs/remotes/origin/main", tip]);
  git(fx.repo, ["checkout", "feat"]);
  fx.resetWork();
  assertPlanParity(
    fx,
    "stale-base",
    fx.baseArgs("item-7", ["--base", fx.base, "--head", fx.head]),
    0,
    `merge --no-edit --no-ff ${tip}`,
  );
});

void test("land-check --plan handles delta chain and defers unported range-diff cleanly", (t) => {
  const fx = fixture(t);
  writeFileSync(join(fx.repo, "fix.txt"), "fix\n");
  git(fx.repo, ["add", "fix.txt"]);
  git(fx.repo, ["commit", "-m", "fix"]);
  const head2 = git(fx.repo, ["rev-parse", "HEAD"]);

  fx.resetWork();
  appendRow(fx.ledger, {
    ...cleanRow("item-7", fx.base, fx.head, "r-1"),
    result: "findings",
    finding_classes: { bug: 1 },
  });
  appendRow(fx.ledger, {
    ...cleanRow("item-7", fx.base, head2, "r-2"),
    delta_from: fx.head,
    resolves: ["r-1"],
  });
  assertPlanParity(
    fx,
    "delta-covered",
    fx.baseArgs("item-7", ["--base", fx.base, "--head", head2]),
    0,
    "to verify landing",
  );

  fx.resetWork();
  appendRow(fx.ledger, {
    ...cleanRow("item-7", fx.base, head2, "r-rd"),
    scope: "range-diff",
    old_base: fx.base,
    old_head: fx.head,
  });
  const argv = fx.baseArgs("item-7", ["--base", fx.base, "--head", head2]);
  const before = snapshot(fx.work);
  const d = fx.direct(argv);
  assert.equal(d.status, "defer", JSON.stringify(d));
  assert.deepEqual(snapshot(fx.work), before);
  assertNoLocks(fx.work, "range-diff direct");
  const ts = fx.run("ts", argv);
  assert.equal(ts.handedOff, true);
  assert.deepEqual(snapshot(fx.work), before);
  assertNoLocks(fx.work, "range-diff ts");
  const py = fx.run("python", argv);
  assert.deepEqual(
    { exitCode: ts.exitCode, stdout: ts.stdout, stderr: ts.stderr },
    { exitCode: py.exitCode, stdout: py.stdout, stderr: py.stderr },
  );
});

void test("land-check --plan emits canonical preflight and defers split-ref edges cleanly", (t) => {
  const fx = fixture(t);
  fx.resetWork();
  assertPlanParity(
    fx,
    "canonical-preflight",
    fx.baseArgs("github.com/org/demo#7", ["--base", fx.base, "--head", fx.head]),
    0,
    '--write-receipt "$LANDING_RECEIPT"',
  );

  for (const [label, rowRef, cliRef, reason] of [
    ["alt-row", "PR-7", "github.com/org/demo#7", "alt-unbound-dirty"],
    ["short-ref", "github.com/org/demo#7", "PR-7", "store-or-ref"],
  ] as const) {
    fx.resetWork();
    appendRow(fx.ledger, cleanRow(rowRef, fx.base, fx.head, "r-split"));
    const argv = fx.baseArgs(cliRef, ["--base", fx.base, "--head", fx.head]);
    const before = snapshot(fx.work);
    const d = fx.direct(argv);
    assert.deepEqual(d, { status: "defer", reason }, label);
    assert.deepEqual(snapshot(fx.work), before, label);
    assertNoLocks(fx.work, `${label} direct`);
    const ts = fx.run("ts", argv);
    assert.equal(ts.handedOff, true, label);
    assert.equal(
      readFileSync(fx.ledger, "utf8"),
      before.find(([n]) => n === "ledger.jsonl")?.[1],
      label,
    );
    assertNoLocks(fx.work, `${label} ts`);
    const py = fx.run("python", argv);
    assert.deepEqual(
      { exitCode: ts.exitCode, stdout: ts.stdout, stderr: ts.stderr },
      { exitCode: py.exitCode, stdout: py.stdout, stderr: py.stderr },
      label,
    );
  }
});

const STRICT = "preferences:\n  review:\n    cross_family_high_risk: true\n";

/** A run Node leaves to Python: nothing written here, and the handoff answers as Python does. */
function assertPlanDefers(
  fx: ReturnType<typeof fixture>,
  label: string,
  argv: readonly string[],
  needle: string,
): void {
  const before = snapshot(fx.work);
  const d = fx.direct(argv);
  assert.equal(d.status, "defer", `${label}: ${JSON.stringify(d)}`);
  assert.deepEqual(snapshot(fx.work), before, `${label}: direct call mutated work dir`);
  const ts = fx.run("ts", argv);
  assert.equal(ts.handedOff, true, `${label}: TS did not hand off`);
  const py = fx.run("python", argv);
  assert.deepEqual(
    [ts.exitCode, ts.stdout, ts.stderr],
    [py.exitCode, py.stdout, py.stderr],
    `${label}: TS != Python`,
  );
  assert.ok(py.stdout.includes(needle), `${label}: missing "${needle}" in:\n${py.stdout}`);
  assert.deepEqual(snapshot(fx.work), before, `${label}: mutated work dir`);
  assertNoLocks(fx.work, label);
}

void test("land-check --plan prints a review-required hold before the retry", (t) => {
  const fx = fixture(t);
  writeFileSync(fx.assets, STRICT);
  fx.resetWork();
  appendRow(fx.ledger, {
    ...cleanRow("item-7", fx.base, fx.head, "r-clean"),
    reviewer: "gpt-5",
    family: "openai",
  });
  const argv = fx.baseArgs("item-7", ["--base", fx.base, "--head", fx.head]);
  argv[argv.indexOf("low")] = "high";
  assertPlanParity(fx, "review-required", argv, 0, "action: hold landing; ");
});

void test("land-check --plan sees a staged candidate behind an amended row", (t) => {
  const fx = fixture(t);
  fx.resetWork();
  const row = (run: string) => cleanRow("item-7", fx.base, fx.head, run);
  appendRow(fx.ledger, row("r-1"));
  writeFileSync(join(fx.repo, "feat.txt"), "staged\n");
  git(fx.repo, ["add", "feat.txt"]);
  const tree = git(fx.repo, ["write-tree"]);
  appendRow(fx.ledger, {
    ...row("r-2"),
    head: tree,
    dirty: true,
    candidate_parent: fx.head,
    candidate_sha256: "a".repeat(64),
    role: "reviewer",
  });
  appendRow(fx.ledger, row("r-1"));
  const argv = fx.baseArgs("item-7", ["--base", fx.base, "--head", fx.head]);
  assertPlanDefers(fx, "amended candidate", argv, "git");
});

void test("land-check --plan checks ledger identity before a dirty-checkout stop", (t) => {
  const fx = fixture(t, "## Orchestration\n- Repo-name: canonical-demo\n- Land: squash merge\n");
  fx.resetWork();
  appendRow(fx.ledger, cleanRow("item-7", fx.base, fx.head, "r-clean"));
  writeFileSync(join(fx.repo, "feat.txt"), "dirty\n");
  const argv = fx.baseArgs("item-7", ["--base", fx.base, "--head", fx.head]);
  assertPlanDefers(fx, "dirty identity", argv, "canonical");
});

void test("land-check --plan leaves an unverified project identity to Python", (t) => {
  const fx = fixture(t, "## Orchestration\n- Land: squash merge\n");
  writeFileSync(fx.assets, STRICT);
  fx.resetWork();
  appendRow(fx.ledger, cleanRow("item-7", fx.base, fx.head, "r-clean"));
  const argv = fx.baseArgs("item-7", ["--base", fx.base, "--head", fx.head]);
  argv[argv.indexOf("low")] = "high";
  assertPlanDefers(fx, "inferred identity", argv, "canonical");
});

void test("land-check --plan holds an unnamed project with the arguments as given", (t) => {
  const fx = fixture(t, "## Orchestration\n- Land: squash merge\n");
  fx.resetWork();
  appendRow(fx.ledger, { repo: "orchard", ref: "item-7", event: "select" });
  assertPlanParity(fx, "unnamed", fx.baseArgs("item-7"), 1, "name the canonical project");
  assertPlanParity(
    fx,
    "unnamed with range",
    fx.baseArgs("item-7", ["--base", fx.base, "--head", fx.head]),
    1,
    "name the canonical project",
  );
});

void test("land-check --plan classifies High risk paths over the inferred range", (t) => {
  const fx = fixture(t, POLICY + "- High risk: *.txt\n");
  writeFileSync(fx.assets, STRICT);
  fx.resetWork();
  assertPlanParity(fx, "high-risk paths", fx.baseArgs("item-7"), 0, "review plan:");
});

const FORGE = "github.com/org/demo#7";
const UNNAMED = "## Orchestration\n- Land: squash merge\n";
const FINDINGS = { result: "findings", finding_classes: { bug: 1 } };

void test("land-check --plan answers an unnamed forge ref before any review round", (t) => {
  const fx = fixture(t, UNNAMED);
  const argv = fx.baseArgs(FORGE, ["--base", fx.base, "--head", fx.head]);
  const answer = "run orch.py land-check --plan";
  fx.resetWork();
  assertPlanParity(fx, "no rows", argv, 0, answer);
  assertPlanParity(fx, "no rows, inferred range", fx.baseArgs(FORGE), 0, answer);
  // A rangeless round under another local label is a different item for Python too.
  appendRow(fx.ledger, { repo: "demo", ref: "item-7", event: "review-round", ...FINDINGS });
  assertPlanParity(fx, "unrelated findings", argv, 0, answer);
});

void test("land-check --plan leaves a forge ref with a related review round to Python", (t) => {
  const fx = fixture(t, UNNAMED);
  const argv = fx.baseArgs(FORGE, ["--base", fx.base, "--head", fx.head]);
  const defers = (label: string, row: Record<string, unknown>) => {
    fx.resetWork();
    appendRow(fx.ledger, row);
    const before = snapshot(fx.work);
    const d = fx.direct(argv);
    assert.equal(d.status, "defer", `${label}: ${JSON.stringify(d)}`);
    assert.deepEqual(snapshot(fx.work), before, `${label}: mutated work dir`);
  };
  for (const ref of [FORGE, "PR-7", "#7", "7", "demo#7", "item-7"]) {
    const row = cleanRow(ref, fx.base, fx.head, "r-prior");
    defers(`clean round under ${ref}`, row);
    defers(`findings round under ${ref}`, { ...row, ...FINDINGS });
  }
  for (const ref of [FORGE, "PR-7"])
    defers(`rangeless findings under ${ref}`, {
      repo: "demo",
      ref,
      event: "review-round",
      ...FINDINGS,
    });
});

void test("non-list provider settings expose no harness aliases in a read-only plan", (t) => {
  const fx = fixture(t);
  fx.resetWork();
  writeFileSync(fx.assets, "providers: {alias: demo}\n");
  assertPlanParity(
    fx,
    "provider map",
    fx.baseArgs("item-7", ["--base", fx.base, "--head", fx.head]),
    0,
    "review plan:",
  );
});

function planner(t: TestContext) {
  const checkout = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  const { dir, repo, env, assets, base, head } = checkout;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = join(dir, "ledger.jsonl");
  writeFileSync(ledger, "");
  const args = { repo, assets, base, head, ledger, plan: true, risk: "low", ref: "item-7" };
  const lines: string[] = [];
  const o = { cwd: repo, env, out: (line: string) => void lines.push(line) };
  // Exercise the planner independently of the CLI's earlier dirty-row admission guard.
  const ports = { ...nodeCompositorPorts(o), precheck: () => undefined };
  const run = (overrides: Partial<typeof ports> = {}) => {
    lines.length = 0;
    const code = planDiscovery(args, { ...ports, ...overrides }, (root) =>
      nodeCheckoutGit(o, root),
    );
    return { code, text: lines.join("\n") };
  };
  return { args, ports, run };
}

void test("candidate advice checks the staged tree and preserves the original round order", (t) => {
  const {
    args: { repo, ledger, base, head, ref },
    run,
  } = planner(t);
  const stage = (value: string) => {
    writeFileSync(join(repo, "feat.txt"), value);
    git(repo, ["add", "feat.txt"]);
  };
  stage("candidate\n");
  const tree = git(repo, ["write-tree"]);
  const prior = cleanRow(ref, base, head, "prior");
  appendRow(ledger, prior);
  appendRow(ledger, {
    ...cleanRow(ref, base, tree, "candidate"),
    dirty: true,
    candidate_parent: head,
    candidate_sha256: "a".repeat(64),
    role: "reviewer",
  });
  appendRow(ledger, prior);
  const result = run();
  assert.equal(result.code, 0);
  assert.ok(
    result.text.includes('test "$(git write-tree)" = ' + tree + " && git commit"),
    result.text,
  );
  assert.equal(git(repo, ["rev-parse", "HEAD"]), head);
  stage("different\n");
  assert.ok(run().text.includes("clean checkout"));
});

void test("an inferred project with review history holds before review", (t) => {
  const { ports, run, args } = planner(t);
  appendRow(args.ledger, cleanRow(args.ref, args.base, args.head, "prior"));
  const policy = ports.planPolicy;
  assert.ok(policy);
  const result = run({
    planPolicy: (pol) => ({ ...policy(pol), required: true, fixedRepo: false }),
  });
  assert.equal(result.code, 3);
  assert.ok(result.text.includes('--repo-name "$CANONICAL_PROJECT"'));
});

void test("scope advice schedules a fresh plan before verification", (t) => {
  const { run } = planner(t);
  const result = run({
    reviewEvidence: ([, pre]) => {
      pre.gate.planAdvice?.("record scope", ["orch.py scope --ref item-7"]);
      return 3;
    },
  });
  assert.equal(result.code, 0);
  assert.ok(result.text.includes("2. orch.py land-check --plan"), result.text);
});
