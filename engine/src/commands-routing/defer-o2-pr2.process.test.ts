import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname } from "node:path";
import process from "node:process";
import test from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { comparable, observe, tree } from "../slice-router/host-shape/tree.ts";
import { beforeEffects } from "../slice-router/wrote.ts";
import {
  ASSETS,
  NOW,
  makeSandbox,
  runPy,
  runTs,
  type Case,
} from "./defer-gate-fixture.process.test.ts";

const hold = (needs: string, ...extra: string[]) => [
  "--ref",
  "PR-9",
  "--user-hold",
  "--needs",
  needs,
  ...extra,
  "--now",
  NOW,
];
const aliased = ASSETS.replace("    status: ok", "    status: ok\n    aliases: [opus]");
const cases: (Pick<Case, "assets" | "name" | "env"> & {
  steps: string[][];
  freshHome?: boolean;
})[] = [
  {
    name: "an alias writes the pool while output and gate filtering use the requested need",
    assets: aliased,
    steps: [hold("provider:OPUS/T3"), hold("provider:OPUS/T3"), hold("provider:claude/T3")],
  },
  {
    name: "a caller-scoped alias resolves through the active harness",
    assets: aliased.replace("aliases: [opus]", "aliases: {codex: [opus]}"),
    env: { AGENT_ORCHESTRATION_HARNESS: "codex" },
    steps: [hold("provider:opus/T3", "--on-recovery")],
  },
  {
    name: "an already scheduled hold needs no assets lock",
    assets:
      ASSETS +
      "followups:\n  - kind: resume\n    ref: PR-9\n    needs: T3\n    after: 2030-01-01T10\n    recorded_at: 2026-12-24T12:00:00+00:00\n",
    steps: [hold("T3", "--after", "2030-01-01T10")],
  },
  {
    name: "a quiet host creates assets and can repeat the hold",
    assets: null,
    freshHome: true,
    steps: [hold("provider:unlisted/T3"), hold("provider:unlisted/T3")],
  },
  ...[
    "2030-01-01T10",
    "20300101",
    "2030-01-01_1030",
    "2030-01-01T10:30:00,1234567+0530",
    "2030-01-01T10+05",
  ].map((after) => ({
    name: `holds accept and preserve ${after} on both calls`,
    steps: [hold("T3", "--after", after), hold("T3", "--after", after)],
  })),
  ...["2030-01-01T10:00z"].map((after) => ({
    name: `holds refuse ${after}`,
    steps: [hold("T3", "--after", after)],
  })),
];

for (const spec of cases) {
  await test(spec.name, () => {
    const py = makeSandbox(spec);
    const ts = makeSandbox(spec);
    try {
      if (spec.freshHome === true)
        for (const box of [py, ts]) rmSync(dirname(box.assetsPath), { recursive: true });
      for (const args of spec.steps) {
        const path = process.env.PATH ?? "";
        const expected = observe(py.base, py.work, path, args, () => {
          const result = runPy(py, args, spec.env);
          return { code: result.status, stdout: result.stdout, stderr: result.stderr };
        });
        const actual = observe(ts.base, ts.work, path, args, () => {
          const result = runTs(ts, args, spec.env);
          assert.equal(result.kind, "handled", JSON.stringify(result));
          return { code: result.exitCode, stdout: result.stdout, stderr: result.stderr };
        });
        assert.deepEqual(actual.outcome, expected.outcome);
        // The first row's random UUID is part of the next step's input.
        const maskKeys = (body: string | undefined) =>
          body?.replaceAll(
            pythonRegex(String.raw`"idempotency_key":"[0-9a-f]{32}"`, "g"),
            '"idempotency_key":"<key>"',
          );
        const got = comparable(actual, true).files;
        const want = comparable(expected, true).files;
        assert.deepEqual(Object.keys(got), Object.keys(want));
        for (const key of Object.keys(want)) {
          if (key.endsWith(".lock.sqlite"))
            assert.ok(got[key] === want[key], `lock contents differ: ${key}`);
          else if (key.endsWith("/ledger.jsonl"))
            assert.equal(maskKeys(got[key]), maskKeys(want[key]), key);
          else assert.equal(got[key], want[key], key);
        }
      }
    } finally {
      for (const box of [py, ts]) rmSync(box.base, { recursive: true, force: true });
    }
  });
}

const unsupported = [
  { name: "24:00 across Python versions", extra: ["--after", "2030-01-01T24:00:00"] },
  { name: "an ISO week date", extra: ["--after", "2030-W01-1"] },
  {
    name: "an existing unmodeled follow-up date",
    assets:
      ASSETS +
      "followups:\n  - kind: resume\n    ref: PR-9\n    needs: T3\n    after: 2030-W01-1\n",
  },
  { name: "an unsupported follow-ups document", assets: ASSETS + "followups: broken\n" },
  {
    name: "a hold with instance limits",
    assets: ASSETS.replace("    status: ok", "    status: ok\n    max_concurrent: 2"),
  },
  {
    name: "a non-string resume ref",
    assets: ASSETS + "followups:\n  - kind: resume\n    ref: 9\n",
  },
  {
    name: "an unsupported durability policy",
    assets: ASSETS + "preferences:\n  daemon:\n    durability: sometimes\n",
  },
  { name: "an unsafe writer sidecar", home: { "ledger.jsonl.write.lock.sqlite-shm": "unsafe\n" } },
  { name: "an unsafe assets lock", home: { "assets.yaml.lock.sqlite": "unsafe\n" } },
  {
    name: "an unsafe gate sidecar",
    home: { "ledger.jsonl.gates.json.lock.sqlite-wal": "unsafe\n" },
  },
];
for (const spec of unsupported) {
  await test(`${spec.name} defers before a write or lock`, () => {
    const box = makeSandbox(spec);
    try {
      const before = tree(box.base);
      const result = beforeEffects(() => runTs(box, hold("T3", ...(spec.extra ?? []))));
      assert.equal(
        result?.kind,
        "defer",
        result === undefined ? "reached a lock or write" : JSON.stringify(result),
      );
      assert.deepEqual(tree(box.base), before);
    } finally {
      rmSync(box.base, { recursive: true, force: true });
    }
  });
}
