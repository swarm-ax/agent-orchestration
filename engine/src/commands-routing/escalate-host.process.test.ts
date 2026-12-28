import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { withLedgerLock } from "../commands/ledger/store.ts";
import { ReadJournal } from "../commands/review/read-journal.ts";
import { pythonRegex } from "../parity/regex.ts";
import { dispatchSliceA } from "../slice-router/entry.ts";
import {
  buildHost,
  comparable,
  guardDefer,
  observe,
  tree,
  type Run,
} from "../slice-router/host-shape/tree.ts";

type Edit = (config: string) => void;
type Case = {
  name: string;
  edit?: Edit;
  flags?: Record<string, string | null>;
  append?: readonly string[];
  reason?: string;
  auto?: boolean;
};

function replace(file: string, from: string, to: string): Edit {
  return (config) => {
    const path = join(config, file);
    const source = readFileSync(path, "utf8");
    assert.ok(source.includes(from), from);
    writeFileSync(path, source.replace(from, to));
  };
}

const pref = (value: string) => replace("assets.yaml", "preferences:", "preferences:\n  " + value);
const pool = (value: string) => replace("assets.yaml", "- id: codex", "- id: codex\n    " + value);
const pause = (key: string) => replace("plans/harvest.md", '"item item-9"', JSON.stringify(key));

function ledgerRow(fields: Record<string, unknown>): Edit {
  return (config) =>
    appendFileSync(
      join(config, "ledger.jsonl"),
      JSON.stringify({
        ts: "2026-12-01T10:14:00+00:00",
        repo: "orchard",
        ref: "item-7",
        ...fields,
      }) + "\n",
    );
}

const history = [
  [
    "capacity",
    {
      event: "capacity",
      provider: "codex",
      model: "gpt-6-2-sol",
      until: "2099-01-01T00:00:00+00:00",
    },
  ],
  [
    "prior escalation",
    {
      event: "escalate",
      role: "implementer",
      from: "codex:gpt-6-2-sol@low",
      to: "codex:gpt-6-2-sol@medium",
    },
  ],
  ["identity correction", { event: "identity-correction" }],
  ["review cap decision", { event: "review-cap", decision: "close-and-redesign" }],
  [
    "review round carrying a cap decision",
    { event: "review-round", run_id: "cap-1", result: "clean", cap_decision: "final-review" },
  ],
] as const;

const cases: Case[] = [
  { name: "the target item is paused", edit: pause("item item-7"), reason: "pause this ref" },
  { name: "the target plan is paused", edit: pause("plan"), reason: "pause this ref" },
  {
    name: "a thread snapshot can link the paused row to the ref",
    edit(config) {
      writeFileSync(
        join(config, "plans/harvest.threads.json"),
        '{"threads":[{"id":"t-9","ref":"item-7"}]}\n',
      );
    },
    reason: "pause this ref",
  },
  {
    name: "a local catalog gates every higher effort",
    edit(config) {
      writeFileSync(join(config, "catalog.local.yaml"), "emergency_efforts: [high, xhigh]\n");
    },
    reason: "next model or unrated rung",
  },
  {
    name: "a local catalog admits the configured path without plans",
    edit(config) {
      rmSync(join(config, "plans"), { recursive: true });
    },
  },
  {
    name: "a ledger without its final newline defers before ranking",
    edit(config) {
      const file = join(config, "ledger.jsonl");
      writeFileSync(file, readFileSync(file).subarray(0, -1));
    },
    append: ["--dry-run"],
    reason: "the ledger lacks a final newline",
  },
  {
    name: "ordinary review rounds can exhaust the review cap",
    edit: replace(
      "../../../orchard/.agents/orchestration.md",
      "- Land: queue",
      '- Land: queue\n- Review-options: {"max_rounds": 1}',
    ),
    reason: "escalation review hold",
  },
  { name: "dry run writes nothing", append: ["--dry-run"] },
  { name: "omitting the run ID generates a receipt ID", flags: { "--run-id": null }, auto: true },
  {
    name: "quota preferences need Python",
    edit: pref("quota: {pacing: advisory}"),
    reason: "configured escalation policy",
  },
  {
    name: "an emergency model cannot escalate without approval",
    flags: { "--current": "codex:gpt-6-3-astra@medium", "--available": "codex:gpt-6-3-astra" },
    reason: "escalation model route",
  },
  {
    name: "the reviewer cannot escalate onto the implementer's model",
    flags: { "--role": "reviewer", "--implementer": "codex:gpt-6-2-sol" },
    reason: "reviewer independence",
  },
  {
    name: "a group can avoid the current model",
    edit: replace(
      "assets.yaml",
      'name: "Huerto pequeño"',
      'name: "Huerto pequeño"\n        policy: avoid',
    ),
    reason: "escalation offer restricted",
  },
  { name: "the next effort must meet the configured floor", edit: pref("tier_floors: {T2: 55}") },
  {
    name: "a zero escalation cap holds",
    edit: pref("escalation: {max: 0}"),
    reason: "the assets file needs the full check",
  },
  {
    name: "findings below the configured threshold hold",
    flags: { "--cause": "findings", "--findings": "2" },
    reason: "escalation findings",
  },
  ...history.map(([name, fields]) => ({
    name,
    edit: ledgerRow(fields),
    reason: "escalation history",
  })),
  {
    name: "an early handback can change status escalation",
    edit: ledgerRow({
      event: "complete",
      role: "implementer",
      outcome: "incomplete",
      effective: "codex:gpt-6-2-sol@medium",
    }),
    flags: { "--cause": "status" },
    reason: "escalation history",
  },
  {
    name: "two spellings of the same offer need Python",
    flags: { "--available": "codex:gpt-6-2-sol,codex:gpt-6.2-sol" },
    reason: "escalation model route",
  },
  {
    name: "fast service tier needs Python",
    edit: pool("service_tier: fast"),
    reason: "escalation offer restricted",
  },
  {
    name: "an empty active ledger needs Python",
    edit(config) {
      writeFileSync(join(config, "ledger.jsonl"), "");
    },
    reason: "escalation ledger or assets",
  },
  {
    name: "fractional score is preserved in the receipt",
    edit(config) {
      pref("tier_floors: {T1: 0}")(config);
      replace(
        "catalog.local.yaml",
        "low: 20, medium: 30, high: 40",
        "low: 0.000001, medium: 0.000002, high: 0.00001",
      )(config);
    },
    flags: {
      "--complexity": "trivial",
      "--current": "codex:fixture-quartz@medium",
      "--available": "codex:fixture-quartz",
    },
  },
];

function argsOf(spec: Case): string[] {
  const flags: Record<string, string | null> = {
    "--role": "implementer",
    "--ref": "item-7",
    "--current": "codex:gpt-6-2-sol@medium",
    "--cause": "rework",
    "--complexity": "standard",
    "--risk": "low",
    "--available": "claude:claude-opus-5-5,codex:gpt-6-2-sol",
    "--run-id": "escalation-test",
    ...spec.flags,
  };
  return [
    ...Object.entries(flags).flatMap(([key, value]) => (value === null ? [] : [key, value])),
    ...(spec.append ?? []),
  ];
}

const root = new URL("../../../", import.meta.url).pathname;
const ledgerName = "home/.config/agent-orchestration/ledger.jsonl";

function normalized(run: Run, auto: boolean) {
  const done = comparable(run, true);
  if (auto) {
    const id = pythonRegex("dispatch-check --selection ([a-f0-9]{32}) --ref").exec(
      done.outcome.stdout,
    )?.[1];
    assert.ok(id !== undefined, done.outcome.stdout);
    assert.ok(done.files[ledgerName]?.includes(`"run_id":"${id}"`) === true);
    done.outcome.stdout = done.outcome.stdout.replace(id, "<run>");
    done.files[ledgerName] = done.files[ledgerName].replace(id, "<run>");
  }
  return done;
}

function sandbox(t: TestContext, edit?: Edit) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "escalate-host-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const box = join(dir, "box");
  writeFileSync(join(dir, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const path = `${dir}:${process.env.PATH ?? ""}`;
  const home = join(box, "home");
  const cwd = join(box, "orchard");
  const now = new Date().toISOString();
  const env = {
    HOME: home,
    PATH: path,
    TZ: process.env.TZ,
    T3CODE_THREAD_ID: "t-1",
    AO_LEDGER_CACHE: "0",
    AO_LEDGER_INDEX: "0",
    _AO_HANDED_OFF: "1",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  const reset = () => {
    buildHost(box, now, path);
    edit?.(join(home, ".config/agent-orchestration"));
  };
  reset();
  const engine = (argv: string[]) =>
    guardDefer(["escalate", ...argv], () =>
      dispatchSliceA("escalate", argv, {
        cwd,
        route: {
          assets: { preferences: { runtime: { engine: "ts" } } },
          env,
          nativeAvailable: true,
          nodeAvailable: true,
        },
      }),
    );
  const oracle = (argv: string[]) => {
    reset();
    return observe(box, cwd, path, argv, () => {
      const result = spawnSync(
        "python3",
        [join(root, "skills/agent-orchestration/scripts/orch.py"), "escalate", ...argv],
        { cwd, env, encoding: "utf8", timeout: 15_000 },
      );
      assert.ifError(result.error);
      return { code: result.status, stdout: result.stdout, stderr: result.stderr };
    });
  };
  return { box, cwd, path, engine, oracle };
}

for (const spec of cases) {
  void test(spec.name, (t) => {
    const { box, cwd, path, engine, oracle } = sandbox(t, spec.edit);
    const argv = argsOf(spec);
    const before = tree(box);
    if (spec.reason === undefined) {
      const actual = observe(box, cwd, path, argv, () => {
        const result = engine(argv);
        assert.equal(result.status, "handled");
        return { code: result.exitCode, stdout: result.stdout, stderr: result.stderr };
      });
      assert.equal(actual.outcome.code, 0, actual.outcome.stdout);
      if (spec.append?.includes("--dry-run") === true) assert.deepEqual(tree(box), before);
      assert.deepEqual(
        normalized(actual, spec.auto ?? false),
        normalized(oracle(argv), spec.auto ?? false),
      );
    } else {
      const result = engine(argv);
      assert.equal(result.status, "defer");
      assert.ok(result.reason.includes(spec.reason), result.reason);
      assert.deepEqual(tree(box), before);
      assert.notEqual(oracle(argv).outcome.code, null);
    }
  });
}

for (const lockExists of [true, false]) {
  void test(`journal conflict under the write lock (preexisting lock: ${lockExists})`, (t) => {
    const { box, engine } = sandbox(t);
    const ledger = join(box, ledgerName);
    if (lockExists) withLedgerLock(ledger, () => undefined);
    const before = tree(box);
    const original = Object.getOwnPropertyDescriptor(ReadJournal.prototype, "verify")
      ?.value as ReadJournal["verify"];
    let calls = 0;
    t.mock.method(ReadJournal.prototype, "verify", function (this: ReadJournal) {
      calls++;
      return calls === 3 ? false : original.call(this);
    });
    const result = engine(argsOf({ name: "" }));
    assert.equal(calls, 3);
    const after = tree(box);
    if (lockExists) {
      assert.equal(result.status, "defer");
      assert.deepEqual(after, before);
    } else {
      assert.equal(result.status, "handled", JSON.stringify(result));
      assert.equal(result.exitCode, 1);
      assert.match(result.stdout, pythonRegex("^error: cannot record escalation in "));
      assert.ok(after[ledgerName + ".write.lock.sqlite"] !== undefined);
      delete after[ledgerName + ".write.lock.sqlite"];
      assert.deepEqual(after, before);
    }
  });
}

for (const [label, extra] of [
  ["--approved without --to", ["--approved"]],
  ["--approved --to unknown target", ["--approved", "--to", "codex:not-a-model@medium"]],
] as const) {
  void test(`R3 F2: quiet host ${label} without --complexity/--risk matches Python`, (t) => {
    const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "escalate-r3-f2-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const home = join(dir, "home");
    const cwd = join(dir, "orchard");
    mkdirSync(home, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    const env = {
      HOME: home,
      PATH: process.env.PATH ?? "",
      TZ: process.env.TZ,
      PYTHONDONTWRITEBYTECODE: "1",
      _AO_HANDED_OFF: "1",
    };
    const argv = [
      "--role",
      "implementer",
      "--ref",
      "item-7",
      "--current",
      "codex:gpt-6-2-sol@medium",
      "--cause",
      "rework",
      "--available",
      "claude:claude-opus-5-5,codex:gpt-6-2-sol",
      ...extra,
    ];
    const actual = dispatchSliceA("escalate", argv, {
      cwd,
      route: {
        assets: { preferences: { runtime: { engine: "ts" } } },
        env,
        nativeAvailable: true,
        nodeAvailable: true,
      },
    });
    const py = spawnSync(
      "python3",
      [join(root, "skills/agent-orchestration/scripts/orch.py"), "escalate", ...argv],
      { cwd, env, encoding: "utf8", timeout: 15_000 },
    );
    assert.ifError(py.error);
    assert.equal(py.status, 1, py.stdout);
    assert.match(py.stdout, pythonRegex("--approved and --to"));
    if (actual.status === "handled") {
      assert.deepEqual(actual, {
        status: "handled",
        exitCode: py.status,
        stdout: py.stdout,
        stderr: py.stderr,
      });
    } else {
      assert.equal(actual.status, "defer");
    }
  });
}
