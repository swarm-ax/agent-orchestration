// Differential parity of the first O2 `defer` slice against real `orch.py`: `--plan` with
// `--user-hold` and argument refusals, `--after` spellings, an empty `--pool-busy`,
// and an unaliased provider in `--needs`.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import process from "node:process";
import test from "node:test";

import { comparable, observe, tree } from "../slice-router/host-shape/tree.ts";
import {
  KNOWN,
  NOW,
  WORKER,
  makeSandbox,
  readGates,
  readLedger,
  runPy,
  runTs,
  type Case,
} from "./defer-gate-fixture.process.test.ts";

const PLAN_HEAD = [
  "# Harvest",
  "",
  "## Current state",
  "",
  "- Owner thread: t-1",
  "",
  "### Items",
  "",
  "| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |",
  "| -- | ---- | ----- | ---------- | ----------- | ------- | ---- | ----- | ------- |",
  "| item-7 | Prune | pending | #7 | no | | | | |",
  "| item-10 | Sharpen | pending | #10 | no | | | | |",
  "",
].join("\n");
const PLAN = { "plans/harvest.md": PLAN_HEAD };
const BROKEN_PLAN = {
  ...PLAN,
  "plans/harvest.md.dispatch.json": "{broken",
};
const ALIASED =
  "version: 1\nproviders:\n  - id: claude\n    status: ok\n    aliases: [opus]\n  - id: codex\n    status: ok\n";
const hold = (ref: string, ...rest: string[]) => [
  "--ref",
  ref,
  "--user-hold",
  "--needs",
  "T3",
  ...rest,
];
const worker = (ref: string, ...rest: string[]) => [
  "--ref",
  ref,
  ...WORKER,
  "--available",
  KNOWN,
  ...rest,
];

const cases: Case[] = [
  {
    name: "user-hold with --plan lists the independent items before the action",
    args: hold("item-7", "--plan", "harvest"),
    home: PLAN,
    exit: 0,
  },
  {
    name: "user-hold with --plan and a single open item adds no batch line",
    args: hold("item-7", "--plan", "harvest"),
    home: {
      "plans/harvest.md": PLAN_HEAD.replace(
        "| item-10 | Sharpen | pending | #10",
        "| x | X | done | #10",
      ),
    },
    exit: 0,
  },
  {
    name: "user-hold with a plan whose item is missing",
    args: hold("item-99", "--plan", "harvest"),
    home: PLAN,
    exit: 1,
  },
  {
    name: "user-hold with a closed plan",
    args: hold("item-7", "--plan", "harvest"),
    home: { "plans/harvest.md": `${PLAN_HEAD}\nClosed: 2026-12-01\n` },
  },
  {
    name: "an empty --plan is Python's to refuse",
    args: hold("item-7", "--plan", ""),
    defers: true,
  },
  {
    name: "user-hold with a broken dispatch receipt defers",
    args: hold("item-7", "--plan", "harvest"),
    home: BROKEN_PLAN,
    defers: true,
  },
  {
    name: "plan is checked before a hold-only flag refusal",
    args: worker("item-7", "--plan", "harvest", "--needs", "T3"),
    home: PLAN,
    exit: 1,
  },
  {
    name: "plan is checked before a missing selection flag refusal",
    args: ["--ref", "item-7", "--plan", "harvest"],
    home: PLAN,
    exit: 1,
  },
  {
    name: "a missing item wins over the flag refusal",
    args: ["--ref", "item-99", "--plan", "harvest"],
    home: PLAN,
    exit: 1,
  },
  {
    name: "plan is checked before a pool cap refusal",
    args: worker("item-7", "--plan", "harvest", "--pool-cap", "0"),
    home: PLAN,
    exit: 1,
  },
  {
    name: "plan is checked before a bad --available refusal",
    args: ["--ref", "item-7", "--plan", "harvest", ...WORKER, "--available", "nocolon"],
    home: PLAN,
    exit: 1,
  },
  ...[
    "2030-01-01T10",
    "2030-01-01 10:30",
    "2030-01-01T10:30:00",
    "2030-01-01T10:30:00.5Z",
    "2030-01-01T10:30-05:00",
    " 2030-01-01 ",
  ].map((after) => ({
    name: `user-hold accepts --after ${JSON.stringify(after)}`,
    args: hold("PR-9", "--after", after),
    exit: 0,
  })),
  ...["", "tomorrow", "+1d", "it's later", "2026-02-30", "2026-13-01T00:00", "0000-01-01"].map(
    (after) => ({
      name: `user-hold refuses --after ${JSON.stringify(after)}`,
      args: hold("PR-9", "--after", after),
      exit: 1,
    }),
  ),
  ...["20300101", "2030-01-01T24:00:00", "2030-W01-1", "2030-01-01T10:00z"].map((after) => ({
    name: `user-hold defers --after ${after}`,
    args: hold("PR-9", "--after", after),
    defers: true,
  })),
  ...["", " , "].map((busy) => ({
    name: `an empty --pool-busy ${JSON.stringify(busy)} is refused`,
    args: worker("PR-9", "--pool-busy", busy),
    exit: 1,
  })),
  {
    name: "a provider that no alias names is unlisted even beside aliases",
    args: ["--ref", "PR-9", "--user-hold", "--needs", "provider:other/T3"],
    assets: ALIASED,
    exit: 0,
  },
  {
    name: "a provider alias in --needs still defers",
    args: ["--ref", "PR-9", "--user-hold", "--needs", "provider:OPUS/T3"],
    assets: ALIASED,
    defers: true,
  },
];

for (const spec of cases) {
  await test(spec.name, () => {
    const [pyBox, tsBox] = [makeSandbox(spec), makeSandbox(spec)];
    try {
      const extra = ["--now", NOW];
      const path = process.env.PATH ?? "";
      if (spec.defers === true) {
        const before = tree(tsBox.base);
        const actual = runTs(tsBox, [...spec.args, ...extra]);
        assert.equal(actual.kind, "defer", JSON.stringify(actual));
        assert.deepEqual(tree(tsBox.base), before, "a defer writes nothing");
        return;
      }
      for (const step of [{ args: spec.args, exit: spec.exit }]) {
        const args = [...step.args, ...extra];
        const ts = observe(tsBox.base, tsBox.work, path, args, () => {
          const actual = runTs(tsBox, args);
          assert.equal(actual.kind, "handled", JSON.stringify(actual));
          return { code: actual.exitCode, stdout: actual.stdout, stderr: actual.stderr };
        });
        const py = observe(pyBox.base, pyBox.work, path, args, () => {
          const expected = runPy(pyBox, args);
          return { code: expected.status, stdout: expected.stdout, stderr: expected.stderr };
        });
        if (step.exit !== undefined) assert.equal(py.outcome.code, step.exit, py.outcome.stdout);
        assert.deepEqual(ts.outcome, py.outcome);
        assert.deepEqual(comparable(ts, true), comparable(py, true));
        assert.deepEqual(readGates(tsBox.ledgerPath), readGates(pyBox.ledgerPath));
        assert.deepEqual(readLedger(tsBox.ledgerPath), readLedger(pyBox.ledgerPath));
      }
    } finally {
      rmSync(pyBox.base, { recursive: true, force: true });
      rmSync(tsBox.base, { recursive: true, force: true });
    }
  });
}

await test("a repeated hold with a short --after defers before writing", () => {
  const box = makeSandbox({});
  try {
    const args = [...hold("PR-9", "--after", "2030-01-01T10"), "--now", NOW];
    const first = runTs(box, args);
    assert.equal(first.kind, "handled", JSON.stringify(first));
    const before = tree(box.base);
    const second = runTs(box, args);
    assert.equal(second.kind, "defer", JSON.stringify(second));
    assert.deepEqual(tree(box.base), before, "a defer writes nothing");
    assert.equal(runPy(box, args).status, 0);
  } finally {
    rmSync(box.base, { recursive: true, force: true });
  }
});
