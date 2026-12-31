// Native landing plan transfer and discovery, compared with the Python CLI.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { fixture, target, plan } from "../../../tooling/process-fixtures/plan-ref.fixture.ts";
import type { Entry } from "../review/ledger-read.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import {
  appendRow,
  cleanRow,
  makeAdapter,
  makeRepoFixture,
} from "./node-compositor-fixture.test.ts";
import { planBinding, planRepoIdentityHold } from "./plan-ref.ts";

type PyJson = Exclude<ReturnType<Entry[1]["get"]>, undefined>;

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
  const round = row({ event: "review-round", result: "clean", dirty: false, run_id: "r1" });
  const entries: readonly Entry[] = [
    [0, impl],
    [1, round],
  ];
  const ctx = {
    git: () => {
      throw new Error("unexpected git read");
    },
    repoDir: "checkout",
    ledgerPath: "ledger",
    catalogPath: "catalog",
  };
  const policy = {
    repo: "demo",
    ref: target,
    aliases: new Map<string, string>(),
    legacyItem: null,
    signal: "none",
    required: false,
  };
  const recheck = (rows: readonly Entry[]) => planBinding(a, policy, rows, ctx);
  assert.deepEqual(recheck(entries), { label: plan });
  for (const event of ["select", "self-review", "complete", "select-floor", "select-receipt"]) {
    assert.throws(() => recheck([...entries, [2, row({ event, worker_run: "review" })]]), {
      message: "plan transfer author evidence",
    });
  }
  const hold = planRepoIdentityHold(a, entries, new Map(), "other", ctx);
  assert.ok((hold ?? "").includes("overlaps"), String(hold));
  assert.equal(planRepoIdentityHold(a, entries, new Map(), "demo", ctx), undefined);
  for (const event of ["review-round", "implementation"]) {
    const unknown = row({ event, ref: "plan_x" });
    assert.throws(() => recheck([...entries, [2, unknown]]), {
      message: "plan transfer ledger identity",
    });
    assert.throws(
      () => planRepoIdentityHold(a, [...entries, [2, unknown]], new Map(), "other", ctx),
      { message: "plan transfer ledger identity" },
    );
  }
  const bad: readonly Entry[] = [
    [0, impl],
    [1, row({ event: "review-round", result: "clean", dirty: false, ref_identity: "bad" })],
  ];
  assert.throws(() => planRepoIdentityHold(a, bad, new Map(), "other", ctx), {
    message: "plan transfer ledger identity",
  });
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
  assert.throws(() => planRepoIdentityHold(a, nsMismatch, new Map(), "other", ctx), {
    message: "plan transfer ledger identity",
  });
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
      "plan transfer ledger identity",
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

// Complete plain histories answer discovery (0 or many), retry (1), or exact transfer.
// Unknown identities in either pass, even unrelated ones, hand off the entire call.
// No hold or handoff may create locks, change the ledger, or leave a receipt.
for (const [id, key] of [
  [plan, plan],
  ["plan_x", "plan_x"],
  ["plan.x", "plan.x"],
  ["team/plan", "team-plan"],
  ["tâche", "t-che"],
] as const) {
  for (const count of [0, 1, 2]) {
    void test(`plan index: ${count} matches with ${id} and unrelated evidence`, (t) => {
      const fx = fixture(t);
      const remote = spawnSync(
        "git",
        ["remote", "set-url", "origin", "git@github.com:org/demo.git"],
        {
          cwd: fx.repo,
          env: fx.env,
        },
      );
      assert.equal(remote.status, 0);
      const argv = fx.args("missing", fx.live);
      for (const flag of ["--base", "--head"]) argv.splice(argv.indexOf(flag), 2);
      fx.reset(count === 2 ? "ambiguous" : "plan");
      const initial = readFileSync(fx.ledger, "utf8")
        .replaceAll(plan, id)
        .replaceAll(`"ref":"${id}"`, `"ref":"${key}"`);
      const unrelated = "other-" + key;
      const reset = () => {
        fx.reset("missing");
        writeFileSync(fx.ledger, count === 0 ? initial.replaceAll(fx.head, fx.base) : initial);
        appendRow(fx.ledger, cleanRow(unrelated, fx.base, fx.base, "other"));
      };
      reset();
      const before = fx.files();
      const direct = landCheckCmd(argv, { cwd: fx.repo, env: fx.env });
      assert.deepEqual(fx.files(), before);
      reset();
      const ts = fx.run("ts", argv);
      const files = fx.files();
      reset();
      const python = fx.run("python", argv);
      assert.deepEqual(ts, python);
      assert.deepEqual(files, fx.files());
      assert.equal(python.exitCode, 3, python.stderr);
      assert.ok(python.stdout.includes(`--base ${fx.base} --head ${fx.head}`), python.stdout);
      assert.ok(
        python.stdout.includes(count === 1 ? "--plan-ref " : "land-check --plan "),
        python.stdout,
      );
      if (id === plan) assert.deepEqual(direct, { status: "handled", ...python });
      else assert.deepEqual(direct, { status: "defer", reason: "plan transfer ledger identity" });
    });
  }
}

void test("an unrelated unknown implementation or review cannot authorize a receipt", (t) => {
  const fx = fixture(t);
  const argv = fx.args(plan, fx.live);
  for (const event of ["implementation", "review-round"]) {
    for (const ref of ["plan_x", "team/plan", "./PR-7", "./7", "../7", "PR-7", "7"]) {
      fx.reset();
      appendRow(fx.ledger, { event, repo: "demo", ref, base: fx.base, head: fx.head });
      const before = fx.files();
      const result = landCheckCmd(argv, { cwd: fx.repo, env: fx.env });
      assert.equal(result.status, "defer", JSON.stringify({ event, ref, result }));
      assert.deepEqual(fx.files(), before);
    }
  }
});
