import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { withLedgerLock } from "../commands/ledger/store.ts";
import { ReadJournal } from "../commands/review/read-journal.ts";
import { pythonRegex } from "../parity/regex.ts";
import { dispatchSliceA } from "../slice-router/entry.ts";
import {
  argsOf,
  ledgerName,
  pause,
  pool,
  pref,
  replace,
  root,
  runCases,
  sandbox,
  type Case,
} from "./escalate-harness.process.test.ts";

const cases: Case[] = [
  {
    name: "missing worker complexity is refused",
    flags: { "--complexity": null },
    quiet: true,
    code: 1,
    says: "--complexity and --risk are required",
  },
  {
    name: "unknown reviewer implementer is refused",
    flags: { "--role": "reviewer", "--implementer": "not-a-model" },
    quiet: true,
    code: 1,
    says: "must be in the catalog",
  },
  {
    name: "missing reviewer findings are refused",
    flags: { "--role": "reviewer", "--cause": "findings" },
    quiet: true,
    code: 1,
    says: "--findings N is required",
  },
  {
    name: "cross-role flags are ignored in Python order",
    flags: { "--coordination": "0", "--implementer": "not-a-model" },
    append: ["--dry-run"],
    says: "note: ignored for --role implementer: --coordination, --implementer",
  },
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
    code: 3,
    quiet: true,
    says: "only emergency models or efforts are higher",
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
    code: 3,
    quiet: true,
    says: "action: run orch.py review-round --cap",
  },
  { name: "dry run writes nothing", append: ["--dry-run"] },
  { name: "omitting the run ID generates a receipt ID", flags: { "--run-id": null }, auto: true },
  {
    name: "quota preferences do not change the next effort",
    edit: pref("quota: {pacing: advisory}"),
  },
  {
    name: "an emergency model cannot escalate without approval",
    flags: { "--current": "codex:gpt-6-3-astra@medium", "--available": "codex:gpt-6-3-astra" },
    code: 3,
    quiet: true,
    says: "only emergency models or efforts are higher",
  },
  {
    name: "a reviewer on the implementer's model moves to another one",
    flags: { "--role": "reviewer", "--implementer": "codex:gpt-6-2-sol" },
    says: "-> claude/claude-opus-5-5 @ xhigh",
  },
  {
    name: "a group can avoid the current model",
    edit: replace(
      "assets.yaml",
      'name: "Huerto pequeño"',
      'name: "Huerto pequeño"\n        policy: avoid',
    ),
    says: "-> claude/claude-opus-5-5 @ xhigh",
  },
  { name: "the next effort must meet the configured floor", edit: pref("tier_floors: {T2: 55}") },
  {
    name: "a zero escalation cap records its friction signal",
    edit: pref("escalation: {max: 0}"),
    code: 3,
    says: "escalation cap reached (0 of 0) for item-7",
  },
  {
    name: "findings below the configured threshold hold",
    flags: { "--cause": "findings", "--findings": "2" },
    quiet: true,
    says: "no escalation (findings below threshold: 2 < 3)",
  },
  {
    name: "the exact current route wins over another spelling of the same model",
    flags: { "--available": "codex:gpt-6-2-sol,codex:gpt-6.2-sol" },
    says: "-> codex/gpt-6-2-sol @ high",
  },
  {
    name: "fast service tier needs Python",
    edit: pool("service_tier: fast"),
    reason: "service tier",
  },
  {
    name: "an empty active ledger gets the receipt and escalation together",
    edit(config) {
      writeFileSync(join(config, "ledger.jsonl"), "");
    },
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

cases.push({
  name: "a rotation size after a quoted hash needs Python to read the assets",
  edit: replace(
    "assets.yaml",
    '  ledger:\n    usage_enabled: true\n    repo_aliases: {orchard-old: orchard, "huerto-añejo": orchard}\n',
    "  ledger: {repo_aliases: {orchard-old: 'orchard#x'}, rotate_bytes: 90000}\n",
  ),
  reason: "assets need Python to read",
});

runCases(cases);

for (const lockExists of [true, false]) {
  void test(`journal conflict under the write lock (preexisting lock: ${lockExists})`, (t) => {
    const { box, files, engine } = sandbox(t);
    const ledger = join(box, ledgerName);
    if (lockExists) withLedgerLock(ledger, () => undefined);
    const before = files();
    const original = Object.getOwnPropertyDescriptor(ReadJournal.prototype, "verify")
      ?.value as ReadJournal["verify"];
    let calls = 0;
    t.mock.method(ReadJournal.prototype, "verify", function (this: ReadJournal) {
      calls++;
      const verified = original.call(this);
      // Under the lock the journal is read again only once the ledger or the assets move.
      if (calls === 2) utimesSync(ledger, 0, 0);
      return calls === 3 ? false : verified;
    });
    const result = engine(argsOf({ name: "" }));
    assert.equal(calls, 3);
    const after = files();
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

void test("a configured host leaves an empty offer list to Python", (t) => {
  const { files, engine } = sandbox(t);
  const before = files();
  for (const available of ["", " , ,", ",,"]) {
    const got = engine(argsOf({ name: "", flags: { "--available": available } }));
    assert.equal(got.status, "defer", JSON.stringify([available, got]));
  }
  assert.deepEqual(files(), before);
});
