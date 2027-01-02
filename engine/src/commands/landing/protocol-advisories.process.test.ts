import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { parseLandCheck } from "../shared/namespace.ts";
import { formatReminders, landCheckCmd as decide, projectLanding } from "./entry-p8.ts";
import { landCheckCmd, nodeCompositorPorts } from "./entry-p9b.ts";
import { pyJsonLoads, type PyObject } from "./forge/entry.ts";
import { cleanRow, makeRepoFixture, runPy } from "./node-compositor-fixture.test.ts";

const ref = "github.com/org/demo#7";
const subject = { ref, repo: "demo" };
const finding = { result: "findings", finding_classes: { security: 3 }, implementer: "org/worker" };
const redesign = { result: "design-gap", finding_classes: { "false-pass": 1 } };
const friction = (label: string) => ({
  ...subject,
  event: "friction",
  ref: label,
  run_id: "one",
  note: "redesign: cut the scope",
});
type Row = Record<string, unknown>;

function fixture(t: TestContext, options: Row = {}) {
  const fx = makeRepoFixture(
    "## Orchestration\n- Repo-name: demo\n- Land: squash merge\n- Review-options: " +
      JSON.stringify(options) +
      "\n",
  );
  const { dir, repo, env, assets, base, head } = fx;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = dir + "/ledger.jsonl";
  const state = dir + "/forge.json";
  writeFileSync(
    state,
    JSON.stringify({
      repo: "github.com/org/demo",
      target: ref,
      base,
      head,
      base_ref: "main",
      draft: false,
      merge_queue: false,
    }),
  );
  const args = [
    "--target",
    ref,
    "--ref",
    ref,
    "--repo-dir",
    repo,
    "--risk",
    "low",
    "--forge-state",
    state,
    "--ledger",
    ledger,
    "--assets",
    assets,
    "--write-receipt",
    dir + "/receipt",
  ];
  const write = (rows: Row[]) =>
    writeFileSync(ledger, rows.map((r) => JSON.stringify(r) + "\n").join(""));
  const python = () => runPy(args, repo, env);
  const native = () => landCheckCmd(args, { cwd: repo, env });
  function parity(rows: Row[], exitCode: number) {
    write(rows);
    const actual = native();
    write(rows);
    const py = python();
    assert.equal(py.exitCode, exitCode, py.stdout + py.stderr);
    assert.deepEqual(actual, { status: "handled", ...py });
    return py.stdout;
  }
  return {
    args,
    assets,
    repo,
    env,
    ledger,
    write,
    python,
    native,
    parity,
    first: cleanRow(ref, base, head, "one"),
  };
}

for (const note of [null, ref, "github.com-org-demo#7"]) {
  void test(`redesign friction note: ${note ?? "missing"}`, (t) => {
    const { first, parity } = fixture(t);
    const rows = [{ ...first, ...redesign }];
    const stdout = parity(note === null ? rows : [...rows, friction(note)], 3);
    assert.equal(stdout.includes("advisory: redesign one:"), note === null, stdout);
  });
}

for (const stop of [false, true]) {
  void test(`regression with stop_on_regression=${stop}`, (t) => {
    const { first, parity } = fixture(t, { stop_on_regression: stop });
    const stdout = parity([{ ...first, ...redesign, result: "regression" }], 3);
    assert.equal(stdout.includes("advisory: redesign one:"), stop, stdout);
  });
}

void test("landing reports the findings escalation", (t) => {
  const { first, parity } = fixture(t);
  const stdout = parity([{ ...first, ...finding }], 3);
  assert.ok(stdout.includes(`advisory: one for ${ref}; run: orch.py escalate`), stdout);
});

for (const count of [2, 3]) {
  void test(`${count} clean ordinary rounds at cap 2 follow Python`, (t) => {
    const { first, parity } = fixture(t, { max_rounds: 2 });
    const rows = Array.from({ length: count }, (_, i) => ({ ...first, run_id: "run" + String(i) }));
    const stdout = parity(rows, count === 2 ? 0 : 3);
    assert.equal(stdout.includes("advisory: PR-7: 3 review rounds exceed cap 2"), count > 2);
  });
}

void test("a ledger reload before locking refreshes the advisory snapshot", (t) => {
  const { write, first, args, repo, env, python } = fixture(t);
  const updated = [{ ...first, ...redesign }];
  write([first]);
  const lines: string[] = [];
  const ports = nodeCompositorPorts({ cwd: repo, env, out: (line) => void lines.push(line) });
  const parsed = parseLandCheck(["land-check", ...args], { cwd: repo, home: env.HOME });
  assert.equal(parsed.status, "ok");
  const lock = ports.recheck.lock;
  let changed = false;
  const code = decide(
    { ...parsed.namespace },
    {
      ...ports,
      recheck: {
        ...ports.recheck,
        lock(deadline, work) {
          if (!changed) {
            changed = true;
            write(updated);
          }
          return lock(deadline, work);
        },
      },
    },
  );
  write(updated);
  const expected = python();
  assert.equal(code, 3);
  assert.equal(expected.exitCode, code);
  assert.ok(expected.stdout.includes("advisory: redesign one:"), expected.stdout);
  assert.equal(lines.join("\n") + "\n", expected.stdout);
});

// Invoke the protocol reporter directly for shapes deliberately deferred by the compositor.
const ORACLE = `
import json, sys
from types import SimpleNamespace
import orch
from orch_landing_report import protocol_reminder
case = json.load(sys.stdin)
args = SimpleNamespace(**case["args"])
orch._begin(args)
policy = SimpleNamespace(repo="demo", ref=case["ref"], assets={}, options=case["options"], ledger_path="ledger")
print(json.dumps(protocol_reminder(orch, args, policy, enumerate(case["rows"]), None)))
`;
const scripts = fileURLToPath(
  new URL("../../../../skills/agent-orchestration/scripts/", import.meta.url),
);
const round = (run_id: string, fields: Row = {}) => ({
  ...subject,
  event: "review-round",
  run_id,
  result: "clean",
  ...fields,
});

function compareProtocol(t: TestContext, rows: Row[], overrides: Row = {}, args: Row = {}) {
  const options = { max_rounds: 3, stop_on_regression: true, after_cap_blocking: [], ...overrides };
  const { repo, env } = fixture(t);
  const py = spawnSync("python3", ["-c", ORACLE], {
    cwd: repo,
    env: { ...env, AO_ENGINE: "python", PYTHONPATH: scripts },
    input: JSON.stringify({ ref, rows, options, args }),
    encoding: "utf8",
  });
  assert.equal(py.status, 0, py.stderr);
  const expected: unknown = JSON.parse(py.stdout);
  const ports = nodeCompositorPorts({ cwd: repo, env, out: () => undefined });
  const policy = {
    repo: "demo",
    assets: new Map(),
    ledgerPath: "ledger",
    lp: { ...subject, aliases: new Map(), options },
  };
  const entries = rows.map((row, i) => [i, pyJsonLoads(JSON.stringify(row)) as PyObject] as const);
  assert.deepEqual(ports.protocolReminder(args, policy, entries)(projectLanding(3)), expected);
  assert.ok(Array.isArray(expected));
  return expected as string[];
}

void test("the protocol reporter explains an overrun below the landing defer", (t) => {
  assert.deepEqual(compareProtocol(t, [round("a"), round("b"), round("c")], { max_rounds: 2 }), [
    "PR-7: 3 review rounds exceed cap 2",
  ]);
});

const select = {
  ...subject,
  event: "select",
  role: "implementer",
  effective: "pool:org/worker@high",
  complexity: "complex",
  risk: "medium",
};
const reset = { ...subject, event: "escalate", role: "implementer" };

void test("patch numbering, a slash model and a selection supply the escalation command", (t) => {
  const rows = [
    select,
    ...["a", "b", "c"].map((run) => round(run, { ...finding, patch_id: "same" })),
  ];
  const lines = compareProtocol(t, rows, { max_rounds: 2, round_counting: "patch" });
  const [line = ""] = lines;
  assert.ok(line.startsWith(`c for ${ref}; run: orch.py escalate`), line);
  assert.ok(line.includes("--current pool:org/worker@high"), line);
  assert.ok(line.includes("--findings 9 --complexity complex --risk medium"), line);
});

void test("a corrected run keeps its first position before the escalation", (t) => {
  const original = round("a");
  const correction = { ...original, ...finding };
  assert.deepEqual(compareProtocol(t, [select, original, reset, correction]), []);
});

void test("findings on a new run start a fresh total after escalation", (t) => {
  const lines = compareProtocol(t, [select, round("a", finding), reset, round("b", finding)]);
  const [line = ""] = lines;
  assert.ok(line.startsWith(`b for ${ref}; run: orch.py escalate`), line);
  assert.ok(line.includes("--findings 3 "), line);
});

for (const full of [false, true]) {
  void test(`protocol output respects --full=${full}`, (t) => {
    const rows = Array.from({ length: 12 }, (_, i) => round("gap" + String(i), redesign));
    const lines = compareProtocol(t, rows, { max_rounds: 13 }, { full });
    assert.equal(lines.length, full ? 12 : 11);
    const last = lines.at(-1) ?? "";
    assert.ok(last.startsWith(full ? "redesign gap11:" : "… 2 more "), last);
  });
}

for (const decision of ["land", "close-and-redesign"]) {
  void test(`protocol recovery for review-cap outcome ${decision}`, (t) => {
    const rows = [
      round("ordinary"),
      { ...subject, event: "review-cap", decision: "final-review", worker_run: "final" },
      round("final", { cap_decision: decision }),
    ];
    const lines = compareProtocol(t, rows);
    if (decision === "land") assert.deepEqual(lines, []);
    else {
      const [line = ""] = lines;
      assert.ok(
        line.startsWith("PR-7: review cap close-and-redesign; run orch.py review-round --cap "),
        line,
      );
    }
  });
}

for (const field of ["effective", "requested", "model"]) {
  void test(`non-ASCII implementer select ${field} defers before locking`, (t) => {
    const { write, first, native, ledger, python } = fixture(t);
    const rung =
      field === "model"
        ? { provider: "pool", model: "réviseur", effort: "high" }
        : { [field]: "pool:réviseur@high" };
    write([{ ...subject, event: "select", role: "implementer", ...rung }, first]);
    assert.equal(native().status, "defer");
    assert.equal(existsSync(ledger + ".reviews.lock.sqlite"), false);
    const py = python();
    assert.equal(py.exitCode, 0, py.stdout + py.stderr);
  });
}

void test("patch budget charges the latest amendment in the first run position", (t) => {
  const { first, parity } = fixture(t, { max_rounds: 3, round_counting: "patch" });
  const rows = [
    { ...first, run_id: "r1", patch_id: "p1" },
    { ...first, run_id: "r2", patch_id: "p1" },
    { ...first, run_id: "r1", patch_id: "p2" },
    { ...first, run_id: "r3", patch_id: "p2" },
  ];
  parity(rows, 0);
  assert.deepEqual(compareProtocol(t, rows, { max_rounds: 2, round_counting: "patch" }), [
    "PR-7: 3 review rounds exceed cap 2",
  ]);
});

void test("cap recovery omits an empty repo directory", (t) => {
  compareProtocol(
    t,
    [round("ordinary"), { ...subject, event: "review-cap", decision: "close-and-redesign" }],
    {},
    { repo: "" },
  );
});

for (const [threshold, wantsEscalation] of [
  ["2.0", false],
  ["2", true],
] as const) {
  void test(`escalation threshold spelling ${threshold}`, (t) => {
    const { assets, first, parity } = fixture(t);
    writeFileSync(
      assets,
      `preferences:
  escalation:
    findings: ${threshold}
`,
    );
    const stdout = parity([{ ...first, ...finding, finding_classes: { security: 2 } }], 3);
    assert.equal(stdout.includes("orch.py escalate"), wantsEscalation, stdout);
  });
}

void test("the compositor isolates exceptions while producing the protocol reminder", (t) => {
  const { repo, env } = fixture(t);
  const ports = nodeCompositorPorts({ cwd: repo, env, out: () => undefined });
  const policy = {
    repo: "demo",
    assets: new Map(),
    ledgerPath: "ledger",
    lp: {
      ...subject,
      aliases: new Map(),
      options: {
        get max_rounds(): number {
          throw new Error("test advisory failure");
        },
      },
    },
  };
  const producer = ports.protocolReminder({}, policy, []);
  assert.deepEqual(formatReminders(projectLanding(3), [producer]), [
    "advisory: reminder unavailable; retry on the next run",
  ]);
});

void test("amendments that push a patch budget over the cap preserve Python's hold", (t) => {
  const { first, parity } = fixture(t, { max_rounds: 3, round_counting: "patch" });
  const rows = [
    ...["r1", "r2", "r3", "r4"].map((run_id) => ({ ...first, run_id, patch_id: "p1" })),
    ...["r1", "r3"].map((run_id) => ({ ...first, run_id, patch_id: "p2" })),
  ];
  const stdout = parity(rows, 3);
  assert.ok(stdout.includes("advisory: PR-7: 4 review rounds exceed cap 3"), stdout);
});

for (const [label, options, row, rel] of [
  [
    "cap action preserves relative ledger spelling and quoting",
    { max_rounds: 1 },
    { result: "findings", finding_classes: { security: 1 } },
    "../it's dir/ledger.jsonl",
  ],
  [
    "redesign advisory preserves relative ledger spelling and quoting",
    { max_rounds: 3 },
    redesign,
    "../it's dir/redesign.jsonl",
  ],
  [
    "escalation advisory preserves relative ledger spelling and quoting",
    { max_rounds: 3 },
    finding,
    "../it's dir/escalate.jsonl",
  ],
  [
    "cap action with omitted --ledger keeps default ledger beside assets",
    { max_rounds: 1 },
    { result: "findings", finding_classes: { security: 1 } },
    null,
  ],
] as const) {
  void test(label, (t) => {
    const fx = makeRepoFixture(
      "## Orchestration\n- Repo-name: demo\n- Land: squash merge\n- Review-options: " +
        JSON.stringify(options) +
        "\n",
    );
    t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
    const ledger =
      rel === null
        ? fx.assets.slice(0, fx.assets.lastIndexOf("/") + 1) + "ledger.jsonl"
        : `${fx.repo}/${rel}`;
    mkdirSync(ledger.slice(0, ledger.lastIndexOf("/")), { recursive: true, mode: 0o700 });
    const seed = { ...cleanRow(ref, fx.base, fx.head, "one"), ...row };
    writeFileSync(ledger, JSON.stringify(seed) + "\n");
    const state = fx.dir + "/forge.json";
    writeFileSync(
      state,
      JSON.stringify({
        repo: "github.com/org/demo",
        target: ref,
        base: fx.base,
        head: fx.head,
        base_ref: "main",
        draft: false,
        merge_queue: false,
      }),
    );
    const args = [
      "--target",
      ref,
      "--ref",
      ref,
      "--repo-dir",
      fx.repo,
      "--risk",
      "low",
      "--forge-state",
      state,
      "--assets",
      fx.assets,
      "--write-receipt",
      fx.dir + "/receipt",
      ...(rel === null ? [] : ["--ledger", rel]),
    ];
    const env = { ...fx.env, AO_ALLOW_PYTHON: "0", AO_NO_DAEMON: "1" };
    const py = runPy(args, fx.repo, env);
    const actual = landCheckCmd(args, { cwd: fx.repo, env });
    assert.equal(py.exitCode, 3, py.stdout + py.stderr);
    assert.deepEqual(actual, { status: "handled", ...py });
  });
}

void test("empty --ledger falls back to policy ledgerPath in protocol advisories", (t) => {
  const rows = [
    round("ordinary"),
    { ...subject, event: "review-cap", decision: "close-and-redesign" },
  ];
  const lines = compareProtocol(t, rows, {}, { ledger: "" });
  assert.ok((lines[0] ?? "").includes("--ledger ledger"), JSON.stringify(lines));
});
