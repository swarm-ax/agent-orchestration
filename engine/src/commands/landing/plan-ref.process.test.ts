// Native landing plan transfer and discovery, compared with the Python CLI.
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

import type { Entry } from "../review/ledger-read.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import type { PyJson } from "./forge/py-json.ts";
import {
  appendRow,
  cleanRow,
  makeAdapter,
  makeRepoFixture,
} from "./node-compositor-fixture.test.ts";
import { planRepoIdentityHold } from "./plan-ref.ts";

const cli = new URL("../../cli.ts", import.meta.url).pathname;
const target = "github.com/org/demo#7";
const plan = "plan-x";

function fixture(t: TestContext) {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const { dir, repo, base, head, assets } = fx;
  const [bin, work] = [join(dir, "bin"), join(dir, "work")];
  mkdirSync(bin);
  const seen = join(dir, "handoff.txt");
  const python = spawnSync("python3", ["-c", "import sys; print(sys.executable)"], {
    encoding: "utf8",
    env: fx.env,
  }).stdout.trim();
  // Records the working files when the engine first hands the command to Python.
  const shim = `#!/bin/sh\ncase "$1" in */adapter) ;; *) [ -e '${seen}' ] || (cd '${work}' && grep -r '' . | sort) > '${seen}';; esac\n`;
  writeFileSync(join(bin, "python3"), `${shim}exec '${python}' "$@"\n`);
  chmodSync(join(bin, "python3"), 0o755);
  const live = { repo: "github.com/org/demo", target, base, head, base_ref: "main" };
  const calls = join(dir, "calls");
  const adapter = makeAdapter(
    join(dir, "adapter"),
    `open(${JSON.stringify(calls)}, "a").write("x")\nprint(${JSON.stringify(JSON.stringify(live))})`,
  );
  const state = join(dir, "state.json");
  writeFileSync(state, JSON.stringify(live));
  const [ledger, receipt] = [join(work, "ledger.jsonl"), join(work, "receipt.json")];
  const env = { ...fx.env, AO_ENGINE_SHADOW: "0", AO_NO_DAEMON: "1", LANG: "C.UTF-8" };
  const files = () =>
    readdirSync(work, { recursive: true, encoding: "utf8" })
      .sort()
      .map((name) => [name, readFileSync(join(work, name), "utf8")] as const);
  function reset(
    rows:
      | "plan"
      | "ambiguous"
      | "cap"
      | "missing"
      | "discovery"
      | "history"
      | "dirty"
      | "candidate" = "plan",
  ) {
    rmSync(work, { recursive: true, force: true });
    rmSync(seen, { force: true });
    rmSync(calls, { force: true });
    mkdirSync(work);
    const review = (ref: string) => {
      const identity = { version: 1, kind: "local", namespace: "demo", local_id: ref };
      const row = {
        repo: "demo",
        ref,
        base,
        head,
        ts: "2026-12-25T09:00:00Z",
        ref_identity: identity,
      };
      appendRow(ledger, { ...row, event: "implementation", model: "gpt-5.4", role: "implementer" });
      appendRow(ledger, {
        ...cleanRow(ref, base, head, `review-${ref}`),
        ref_identity: identity,
        ...(rows === "dirty" ? { dirty: true } : {}),
        ...(rows === "candidate"
          ? { candidate_sha256: "a".repeat(64), candidate_parent: "b".repeat(40) }
          : {}),
      });
    };
    if (rows === "missing") writeFileSync(ledger, "");
    else if (rows === "discovery") appendRow(ledger, cleanRow(target, base, head, "own"));
    else review(plan);
    if (rows === "ambiguous") review("plan-y");
    if (rows === "history") review(plan);
    if (rows === "cap")
      appendRow(ledger, {
        event: "review-cap",
        repo: "demo",
        ref: plan,
        decision: "ask",
        ts: "2026-12-25T11:00:00Z",
      });
  }
  const shared = [
    "land-check",
    "--ref",
    target,
    "--repo",
    repo,
    "--risk",
    "low",
    "--base",
    base,
    "--head",
    head,
    "--ledger",
    ledger,
    "--assets",
    assets,
  ];
  const args = (ref: string, source: readonly string[]) => [
    ...shared,
    "--target",
    target,
    "--write-receipt",
    receipt,
    ...source,
    `--plan-ref=${ref}`,
  ];
  const run = (mode: "ts" | "python", argv: readonly string[]) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...argv], {
      cwd: repo,
      encoding: "utf8",
      input: "",
      timeout: 40_000,
      env: { ...env, AO_ENGINE: mode, PATH: `${bin}:${fx.env["PATH"] ?? ""}` },
    });
    return { exitCode: status, stdout, stderr };
  };
  const receiptText = () => (existsSync(receipt) ? readFileSync(receipt, "utf8") : null);
  return {
    args,
    shared,
    receiptText,
    env,
    files,
    reset,
    repo,
    base,
    head,
    ledger,
    run,
    calls,
    seen,
    live: ["--adapter", adapter],
    file: ["--forge-state", state],
  };
}

for (const [name, ref, source, rows, code, message] of [
  ["transfers an exact reviewed plan", plan, "live", "plan", 0, "pass the receipt"],
  ["names the overlapping plan", "plan-y", "live", "plan", 3, `--plan-ref ${plan}`],
  [
    "requires a reviewed plan",
    plan,
    "live",
    "missing",
    3,
    "find it with orch.py land-check --plan",
  ],
  [
    "refuses two matching plans",
    plan,
    "live",
    "ambiguous",
    3,
    "find it with orch.py land-check --plan",
  ],
  ["includes the plan's cap decision without a base", plan, "live", "cap", 3, "review-round --cap"],
  [
    "refuses duplicate implementations for the same range",
    plan,
    "live",
    "history",
    3,
    "find it with orch.py land-check --plan",
  ],
  ["rejects an empty label", "", "live", "plan", 3, "pass a local plan label"],
  ["rejects a forge label", target, "live", "plan", 3, "pass a local plan label"],
  [
    "rejects Unicode labels with a state file",
    "tâche",
    "file",
    "plan",
    3,
    "pass a local plan label",
  ],
  ["rejects a forge state file", plan, "file", "plan", 3, "pass a local plan label"],
] as const) {
  void test(`land-check --plan-ref ${name}`, (t) => {
    const fx = fixture(t);
    const argv = fx.args(ref, fx[source]);
    fx.reset(rows);
    const direct = landCheckCmd(argv, { cwd: fx.repo, env: fx.env });
    assert.equal(direct.status, "handled", JSON.stringify(direct));
    if (message === "pass a local plan label") assert.ok(!existsSync(fx.calls));

    fx.reset(rows);
    const ts = fx.run("ts", argv);
    const receipt = fx.receiptText();
    assert.ok(!existsSync(fx.seen), "engine fell back to Python");
    fx.reset(rows);
    const python = fx.run("python", argv);
    assert.deepEqual(ts, python);
    assert.deepEqual(direct, { status: "handled", ...python });
    assert.equal(python.exitCode, code, python.stdout + python.stderr);
    assert.ok(python.stdout.includes(message), python.stdout);
    assert.equal(fx.receiptText(), receipt);
    assert.equal(receipt !== null, code === 0);
  });
}

for (const [name, ref, rows] of [
  ["overlapping plan", "plan-y", "plan"],
  ["plan discovery", "missing", "missing"],
] as const) {
  void test(`land-check --plan-ref keeps the adapter's range in the ${name} retry`, (t) => {
    const fx = fixture(t);
    spawnSync("git", ["remote", "set-url", "origin", "git@github.com:org/demo.git"], {
      cwd: fx.repo,
      env: fx.env,
    });
    const argv = fx.args(ref, fx.live);
    for (const flag of ["--base", "--head"]) argv.splice(argv.indexOf(flag), 2);
    fx.reset(rows);
    const direct = landCheckCmd(argv, { cwd: fx.repo, env: fx.env });
    assert.equal(direct.status, "handled", JSON.stringify(direct));
    fx.reset(rows);
    const python = fx.run("python", argv);
    assert.deepEqual(direct, { status: "handled", ...python });
    assert.equal(python.exitCode, 3, python.stdout + python.stderr);
    assert.ok(python.stdout.includes(`--base ${fx.base} --head ${fx.head}`), python.stdout);
  });
}

void test("land-check --plan discovers a reviewed range without writes", (t) => {
  const fx = fixture(t);
  const argv = [...fx.shared, "--plan"];
  fx.reset("discovery");
  const before = fx.files();
  const direct = landCheckCmd(argv, { cwd: fx.repo, env: fx.env });
  assert.equal(direct.status, "handled", JSON.stringify(direct));
  assert.deepEqual(fx.files(), before);
  const python = fx.run("python", argv);
  assert.deepEqual(direct, { status: "handled", ...python });
  assert.equal(python.exitCode, 0);
  assert.ok(python.stdout.includes("to verify landing"));
  assert.deepEqual(fx.files(), before);
  assert.ok(!existsSync(fx.calls));
});

for (const [rows, extra, reason, message] of [
  ["dirty", [], "plan transfer ledger history", "current evidence is from a dirty tree"],
  [
    "candidate",
    [],
    "plan transfer ledger history",
    "candidate not applied: commit parent differs from the reviewed checkout HEAD",
  ],
] as const) {
  void test(`land-check --plan-ref defers ${rows} before writing`, (t) => {
    const fx = fixture(t);
    const argv = [...fx.args(plan, fx.live), ...extra];
    fx.reset(rows);
    const before = fx.files();
    const direct = landCheckCmd(argv, { cwd: fx.repo, env: fx.env });
    assert.deepEqual(direct, { status: "defer", reason });
    assert.deepEqual(fx.files(), before);

    const ts = fx.run("ts", argv);
    assert.ok(existsSync(fx.seen), "engine did not hand off to Python");
    const ledger = (before[0]?.[1] ?? "").trimEnd().split("\n");
    assert.deepEqual(
      readFileSync(fx.seen, "utf8").trimEnd().split("\n"),
      ledger.map((line) => `./ledger.jsonl:${line}`).sort(),
    );
    const receipt = fx.receiptText();
    fx.reset(rows);
    const python = fx.run("python", argv);
    assert.deepEqual(ts, python);
    assert.ok(python.stdout.includes(message), python.stdout);
    assert.equal(fx.receiptText(), receipt);
    if (rows !== "candidate") {
      assert.equal(python.exitCode, 3, python.stdout + python.stderr);
      assert.equal(receipt, null);
    }
  });
}

void test("land-check --plan-ref holds a repository mismatch with exact Python parity", (t) => {
  const fx = fixture(t);
  const argv = [...fx.args(plan, fx.live), "--repo-name", "other"];
  fx.reset("plan");
  const direct = landCheckCmd(argv, { cwd: fx.repo, env: fx.env });
  assert.equal(direct.status, "handled", JSON.stringify(direct));
  fx.reset("plan");
  const ts = fx.run("ts", argv);
  assert.ok(!existsSync(fx.seen), "engine fell back to Python");
  assert.equal(fx.receiptText(), null);
  fx.reset("plan");
  const python = fx.run("python", argv);
  assert.deepEqual(ts, python);
  assert.deepEqual(direct, { status: "handled", ...python });
  assert.equal(python.exitCode, 3, python.stdout + python.stderr);
  assert.ok(python.stdout.includes("overlaps"), python.stdout);
});

void test("land-check --plan-ref handles extra live payload fields, linked_issues, and SSH remotes", (t) => {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const { dir, repo, base, head, assets } = fx;
  const work = join(dir, "work");
  mkdirSync(work);
  const [ledger, receipt] = [join(work, "ledger.jsonl"), join(work, "receipt.json")];
  const live = {
    repo: "github.com/org/demo",
    target,
    base,
    head,
    base_ref: "main",
    linked_issues: ["github.com/org/demo#42"],
    draft: false,
  };
  const adapter = makeAdapter(
    join(dir, "adapter"),
    `print(${JSON.stringify(JSON.stringify(live))})`,
  );
  spawnSync("git", ["remote", "set-url", "origin", "git@github.com:org/demo.git"], {
    cwd: repo,
    env: fx.env,
  });
  spawnSync("git", ["remote", "add", "upstream", "https://github.com/other/upstream.git"], {
    cwd: repo,
    env: fx.env,
  });
  const identity = { version: 1, kind: "local", namespace: "demo", local_id: plan };
  appendRow(ledger, {
    repo: "demo",
    ref: "unrelated-item",
    event: "review-round",
    result: "clean",
    ts: "2026-12-25T08:00:00Z",
  });
  appendRow(ledger, {
    repo: "demo",
    ref: plan,
    base,
    head,
    ts: "2026-12-25T09:00:00Z",
    ref_identity: identity,
    event: "implementation",
    model: "gpt-5.4",
    role: "implementer",
  });
  appendRow(ledger, {
    ...cleanRow(plan, base, head, `review-${plan}`),
    ref_identity: identity,
  });
  const argv = [
    "land-check",
    "--ref",
    target,
    "--repo",
    repo,
    "--risk",
    "low",
    "--base",
    base,
    "--head",
    head,
    "--ledger",
    ledger,
    "--assets",
    assets,
    "--target",
    target,
    "--write-receipt",
    receipt,
    "--adapter",
    adapter,
    `--plan-ref=${plan}`,
  ];
  const env = { ...fx.env, AO_ENGINE_SHADOW: "0", AO_NO_DAEMON: "1", LANG: "C.UTF-8" };
  const direct = landCheckCmd(argv, { cwd: repo, env });
  assert.equal(direct.status, "handled", JSON.stringify(direct));
  assert.equal(direct.exitCode, 0, direct.stdout + direct.stderr);
  assert.ok(direct.stdout.includes("pass the receipt"), direct.stdout);
});

void test("planRepoIdentityHold defers malformed ref_identity and same resolvedRepo", () => {
  const [base, head] = ["a".repeat(40), "b".repeat(40)];
  const a = { plan_ref: plan, base, head, target, ref: target };
  const row = (extra: Record<string, PyJson>) =>
    new Map<string, PyJson>(Object.entries({ repo: "demo", ref: plan, base, head, ...extra }));
  const impl = row({ event: "implementation" });
  const round = row({ event: "review-round", result: "clean", dirty: false });
  const entries: readonly Entry[] = [
    [0, impl],
    [1, round],
  ];
  const hold = planRepoIdentityHold(a, entries, new Map(), "other", {});
  assert.ok((hold ?? "").includes("overlaps"), String(hold));
  assert.equal(planRepoIdentityHold(a, entries, new Map(), "demo", {}), undefined);
  const bad: readonly Entry[] = [
    [0, impl],
    [1, row({ event: "review-round", result: "clean", dirty: false, ref_identity: "bad" })],
  ];
  assert.equal(planRepoIdentityHold(a, bad, new Map(), "other", {}), undefined);
  const nsMismatch: readonly Entry[] = [
    [0, impl],
    [
      1,
      row({
        event: "review-round",
        result: "clean",
        dirty: false,
        ref_identity: new Map<string, PyJson>(
          Object.entries({ version: 1, kind: "local", namespace: "other", local_id: plan }),
        ),
      }),
    ],
  ];
  assert.equal(planRepoIdentityHold(a, nsMismatch, new Map(), "other", {}), undefined);
});

void test("land-check --plan-ref normalizes SHA whitespace and matches Python on ambiguity", (t) => {
  const fx = fixture(t);
  fx.reset("plan");
  const { base, head, ledger, repo, env } = fx;
  const idY = { version: 1, kind: "local", namespace: "demo", local_id: "plan-y" };
  appendRow(ledger, {
    repo: "demo",
    ref: "plan-y",
    base: `${base} `,
    head: head.toUpperCase(),
    ts: "2026-12-25T09:05:00Z",
    ref_identity: idY,
    event: "implementation",
    model: "gpt-5.4",
    role: "implementer",
  });
  appendRow(ledger, {
    ...cleanRow("plan-y", `${base} `, head.toUpperCase(), "review-plan-y"),
    ref_identity: idY,
  });
  const argv = fx.args(plan, fx.live);
  const direct = landCheckCmd(argv, { cwd: repo, env });
  const python = fx.run("python", argv);
  assert.equal(python.exitCode, 3, python.stdout + python.stderr);
  assert.deepEqual(direct, { status: "handled", ...python });
});

void test("land-check --plan-ref defers on prior forge implementation boundary and namespace mismatch", (t) => {
  for (const [label, extra, expectedReason] of [
    [
      "prior forge implementation",
      (base: string, head: string) => ({
        repo: "demo",
        ref: target,
        base,
        head,
        ts: "2026-12-25T08:00:00Z",
        event: "implementation",
        model: "gpt-5.4",
        role: "implementer",
      }),
      "plan transfer forge boundary",
    ],
    [
      "ref_identity namespace mismatch",
      (base: string, head: string) => ({
        ...cleanRow(plan, base, head, "review-ns-mismatch"),
        ref_identity: { version: 1, kind: "local", namespace: "other", local_id: plan },
      }),
      "plan transfer ledger identity",
    ],
  ] as const) {
    const fx = fixture(t);
    fx.reset(label === "prior forge implementation" ? "missing" : "plan");
    const row = extra(fx.base, fx.head);
    appendRow(fx.ledger, row);
    if (label === "prior forge implementation") {
      const id = { version: 1, kind: "local", namespace: "demo", local_id: plan };
      appendRow(fx.ledger, {
        repo: "demo",
        ref: plan,
        base: fx.base,
        head: fx.head,
        ts: "2026-12-25T09:00:00Z",
        ref_identity: id,
        event: "implementation",
        model: "gpt-5.4",
        role: "implementer",
      });
      appendRow(fx.ledger, {
        ...cleanRow(plan, fx.base, fx.head, `review-${plan}`),
        ref_identity: id,
      });
    }
    const argv = fx.args(plan, fx.live);
    const direct = landCheckCmd(argv, { cwd: fx.repo, env: fx.env });
    assert.deepEqual(direct, { status: "defer", reason: expectedReason }, label);
  }
});
