import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { dispatchSliceA } from "../slice-router/entry.ts";
import { buildHost, guardDefer, tree } from "../slice-router/host-shape/tree.ts";

const args = [
  "--role",
  "implementer",
  "--ref",
  "item-7",
  "--current",
  "codex:gpt-6-2-sol@medium",
  "--cause",
  "rework",
  "--complexity",
  "standard",
  "--risk",
  "low",
  "--available",
  "claude:claude-opus-5-5,codex:gpt-6-2-sol",
  "--run-id",
  "escalation-test",
];

const cases: { name: string; edit: (config: string) => void; reason: string }[] = [
  {
    name: "the target item is paused",
    edit(config) {
      const plan = join(config, "plans/harvest.md");
      writeFileSync(plan, readFileSync(plan, "utf8").replace('"item item-9"', '"item item-7"'));
    },
    reason: "pause this ref",
  },
  {
    name: "the target plan is paused",
    edit(config) {
      const plan = join(config, "plans/harvest.md");
      writeFileSync(plan, readFileSync(plan, "utf8").replace('"item item-9"', '"plan"'));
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
    name: "this item already has a review cap decision",
    edit(config) {
      appendFileSync(
        join(config, "ledger.jsonl"),
        '{"event":"review-cap","repo":"orchard","ref":"item-7","decision":"close-and-redesign"}\n',
      );
    },
    reason: "escalation history",
  },
];

for (const { name, edit, reason } of cases) {
  void test(name, () => {
    const box = mkdtempSync(join(tmpdir(), "escalate-host-"));
    try {
      const now = new Date().toISOString();
      const path = process.env.PATH ?? "";
      buildHost(box, now, path);
      const home = join(box, "home");
      edit(join(home, ".config/agent-orchestration"));
      const before = tree(box);
      const result = guardDefer(["escalate", ...args], () =>
        dispatchSliceA("escalate", args, {
          cwd: join(box, "orchard"),
          route: {
            assets: { preferences: { runtime: { engine: "ts" } } },
            env: { HOME: home, PATH: path, TZ: process.env.TZ, T3CODE_THREAD_ID: "t-1" },
            nativeAvailable: true,
            nodeAvailable: true,
          },
        }),
      );
      assert.equal(result.status, "defer");
      assert.ok(result.reason.includes(reason), result.reason);
      assert.deepEqual(tree(box), before);
    } finally {
      rmSync(box, { recursive: true, force: true });
    }
  });
}
