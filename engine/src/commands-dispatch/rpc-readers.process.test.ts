// A dispatch-check input swapped for a special file between reads must be refused, not read.
import assert from "node:assert/strict";
import fs, { mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, mock, test } from "node:test";

import { bindSelection } from "../commands/plans/dispatch-bind.ts";
import { setRpcNoStdin } from "../stdin-handover.ts";
import { planTexts } from "./pause-check.ts";
import { openDispatchJournal } from "./receipt-lookup.ts";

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

void test("the dispatch journal refuses special assets before a gate can use them", () => {
  const assetsPath = special("assets.yaml");
  const env = { cwd: work, repoRoot: work, assetsPath, env: {} };
  const prepared = {
    assetsPath,
    home: work,
    ledger: join(work, "ledger.jsonl"),
    now: 0,
    nowMicros: 0n,
  };
  assert.throws(() => openDispatchJournal(prepared, env), {
    message: "not a regular file",
  });
});

void test("the dispatch binding refuses special assets", () => {
  const sel = {
    accepted: { assets: new Map(), assetsPath: special("bind.yaml"), view: { real: work } },
    plan: {},
    env: { env: {} },
  } as unknown as Parameters<typeof bindSelection>[0];
  assert.throws(() => bindSelection(sel, "key"), { code: "EINVAL" });
});
