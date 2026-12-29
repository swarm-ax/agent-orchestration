// A dispatch-check input swapped for a special file between reads must be refused, not read.
import assert from "node:assert/strict";
import fs, { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, mock, test } from "node:test";

import { bindSelection } from "../commands/plans/dispatch-bind.ts";
import { setRpcNoStdin } from "../stdin-handover.ts";
import { planTexts } from "./pause-check.ts";
import { commitDispatchGate } from "./verdict-gate.ts";

const work = mkdtempSync(join(tmpdir(), "rpc-readers-"));
after(() => rmSync(work, { recursive: true, force: true }));
let prior = false;
beforeEach(() => {
  prior = setRpcNoStdin(true);
});
afterEach(() => {
  setRpcNoStdin(prior);
  mock.restoreAll();
  syncBuiltinESMExports();
});
// A character device reads as empty, so only the descriptor check can refuse it.
const special = (name: string): string => {
  const path = join(work, name);
  rmSync(path, { force: true });
  symlinkSync("/dev/null", path);
  return path;
};

void test("a plan swapped after its stat is not read", () => {
  const folder = join(work, "plans");
  mkdirSync(folder);
  const path = special("plans/plan.md");
  // The stat of the plan saw the regular file the link replaced.
  const stat = fs.statSync;
  const file = stat(import.meta.filename);
  mock.method(fs, "statSync", (target: fs.PathLike, options?: fs.StatOptions) =>
    target === path ? file : stat(target, options),
  );
  syncBuiltinESMExports();
  assert.throws(() => planTexts(folder), { message: "plan is not readable UTF-8" });
});

void test("the dispatch gate refuses special assets", () => {
  const real = join(work, "ledger.jsonl");
  writeFileSync(`${real}.gates.json`, "{}\n");
  const assetsPath = special("assets.yaml");
  const attempt = {
    accepted: { assets: new Map(), assetsPath, view: { real } },
    plan: {
      subject: { repo: "o/r", ref: "beds" },
      settings: { missing: [] },
      now: "2026-01-01T00:00:00Z",
    },
  } as unknown as Parameters<typeof commitDispatchGate>[0];
  const env = { cwd: work, repoRoot: work, assetsPath, env: {} };
  assert.throws(
    () =>
      commitDispatchGate(
        attempt,
        { ...env, lockBudget: { lock: () => assert.fail("locked") } as never },
        () => assert.fail("bound"),
      ),
    { code: "EINVAL" },
  );
});

void test("the dispatch binding refuses special assets", () => {
  const sel = {
    accepted: { assets: new Map(), assetsPath: special("bind.yaml"), view: { real: work } },
    plan: {},
    env: { env: {} },
  } as unknown as Parameters<typeof bindSelection>[0];
  assert.throws(() => bindSelection(sel, "key"), { code: "EINVAL" });
});
