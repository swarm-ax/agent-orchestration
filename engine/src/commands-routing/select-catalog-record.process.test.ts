// `orch.py select --ref --run-id --catalog`, against Python.
// Answered: one receipt for an implementer or reviewer item, its cap hold, a reused run ID, and a
// catalog that cannot be opened. Inputs changed before the lock are ranked again under it.
// Deferred unchanged, with no output, lock or write: every other recording form, an unsupported
// input, a quota hold and a gate already pending.
// Never: a receipt ranked from a replaced catalog, a defer once the lock is held, a blocking open.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  boxed,
  catalogOf,
  flagged,
  forge,
  gateIndex,
  index,
  item,
  local,
  overlay,
  plain,
  roles,
  rows,
  state,
  twin,
  type Shown,
} from "../../tooling/parity/select-catalog-fixture.ts";
import {
  jsonLine,
  provenRound,
  pythonSelect,
  type Box,
} from "../../tooling/parity/select-journal-fixture.ts";
import { skillFile } from "../skill-dir.ts";
import { resetWrite } from "../slice-router/wrote.ts";
import { runSelect } from "./entry.ts";

function native(b: Box, args: string[]): Shown {
  resetWrite();
  const result = runSelect(args, b.env);
  if (result.kind !== "handled") assert.fail(JSON.stringify(result));
  return { status: result.exitCode, stdout: result.stdout, stderr: result.stderr };
}
function python(b: Box, args: string[]): Shown {
  const { status, stdout, stderr } = pythonSelect(b, args);
  return { status, stdout, stderr };
}

/** Python opens each input after the lock, so an event at the lock is one before its call. */
function same(t: TestContext, b: Box, args: string[], atLock?: (b: Box) => void): Shown {
  const other = twin(t, b);
  let locked = 0;
  b.env.selectHooks = {
    beforeLock: () => {
      if (locked++ === 0) atLock?.(b);
    },
  };
  const got = native(b, args);
  if (atLock !== undefined) assert.equal(locked, 1, "one lock");
  atLock?.(other);
  assert.deepEqual(got, python(other, args));
  assert.deepEqual(state(b), state(other));
  return got;
}

function defers(b: Box, args: string[]): string {
  resetWrite();
  b.env.selectHooks = { beforeLock: () => assert.fail("entered lock path") };
  const before = state(b);
  const result = runSelect(args, b.env);
  if (result.kind !== "defer") assert.fail(JSON.stringify(result));
  assert.deepEqual(state(b), before);
  return result.reason;
}

for (const [role, args] of Object.entries(roles))
  for (const ref of [forge, "#7", "api"])
    await test(`--catalog records the ${role} receipt of ${ref}`, (t) => {
      const b = boxed(t);
      const run = ["--ref", ref, "--run-id", "turn-1", ...flagged];
      const got = same(t, b, [...args, ...run]);
      assert.equal(got.status, 0, got.stdout);
      assert.deepEqual(
        rows(b).map((row) => row["rung"]),
        [role === "reviewer" ? "codex:engine-b@high" : "claude:engine-a@high"],
      );
    });

await test("the shipped catalog, a local overlay and an unrelated gate record alike", (t) => {
  const offers = ["--available", "claude:claude-opus-5-5,codex:gpt-6-2-sol"];
  const shipped = `--catalog=${skillFile("catalog.yaml")}`;
  same(t, boxed(t), [...roles.implementer, ...offers, ...item, shipped]);
  const b = boxed(t);
  writeFileSync(local(b), overlay);
  same(t, b, plain);
  assert.equal(rows(b)[0]?.["rung"], "codex:engine-b@high");
  writeFileSync(index(b), gateIndex("item-" + "0".repeat(24)));
  same(t, b, [...plain, "--run-id", "turn-2"]);
});

const lockEvents: Record<string, (b: Box) => void> = {
  "F5 a removed catalog": (b) => rmSync(join(b.work, "alt.yaml")),
  "F5 a catalog replaced by a directory": (b) => {
    rmSync(join(b.work, "alt.yaml"));
    mkdirSync(join(b.work, "alt.yaml"));
  },
  "F5 a local overlay replaced by a directory": (b) => mkdirSync(local(b)),
  "F8 a mutated catalog": (b) => writeFileSync(join(b.work, "alt.yaml"), catalogOf(1, 66)),
  "F8 a replaced catalog": (b) => {
    writeFileSync(join(b.work, "next"), catalogOf(1, 66));
    renameSync(join(b.work, "next"), join(b.work, "alt.yaml"));
  },
  "F8 a new local overlay": (b) => writeFileSync(local(b), overlay),
  "F8 a new plan": (b) =>
    writeFileSync(join(dirname(b.ledger), "plans", "new.md"), "# P\n\n## Current state\n"),
  "a run ID another call used": (b) => {
    writeFileSync(b.ledger, jsonLine({ event: "select-receipt", run_id: "turn-1" }));
  },
  "a removed catalog and a used run ID": (b) => {
    writeFileSync(b.ledger, jsonLine({ event: "select-receipt", run_id: "turn-1" }));
    rmSync(join(b.work, "alt.yaml"));
  },
  "a review cap": (b) =>
    writeFileSync(b.ledger, [0, 1, 2].map((at) => jsonLine(provenRound(at))).join("")),
  "a gate left pending": (b) => writeFileSync(index(b), gateIndex(forge)),
};
for (const [name, event] of Object.entries(lockEvents))
  await test(`${name} at the lock is what Python ranks`, (t) => {
    const got = same(t, boxed(t), plain, event);
    assert.ok(got.stdout.includes("action: "), got.stdout);
  });

await test("the review cap repeats --catalog", (t) => {
  const b = boxed(t, [0, 1, 2].map((at) => jsonLine(provenRound(at))).join(""));
  const got = same(t, b, plain);
  assert.equal(got.status, 3, got.stdout);
  assert.ok(got.stdout.includes("--catalog alt.yaml"), got.stdout);
});

await test("F6 an input Python cannot rank natively under the lock stops without a defer", (t) => {
  const alt = (b: Box) => join(b.work, "alt.yaml");
  const changes: [string, (b: Box) => void][] = [
    ["not a regular file", (b) => (rmSync(alt(b)), execFileSync("mkfifo", [alt(b)]))],
    ["unsupported catalog", (b) => writeFileSync(alt(b), "models: [\n")],
    ["dangling input", (b) => symlinkSync("absent", local(b))],
  ];
  for (const [reason, change] of changes) {
    const b = boxed(t);
    b.env.selectHooks = { beforeLock: () => change(b) };
    assert.deepEqual(native(b, plain), {
      status: 1,
      stdout: "action: select inputs changed while waiting for the reviews lock; rerun select\n",
      stderr: "",
    });
    assert.deepEqual(rows(b), []);
    // The rerun it asks for settles the input before the lock.
    assert.equal(defers(b, plain), reason);
  }
});

await test("every unsupported recording defers before it reads, locks or writes", (t) => {
  const b = boxed(t);
  mkdirSync(join(b.work, "boards"));
  const reason = "recording with alternate select inputs";
  const absent = ["--catalog", "absent"];
  const forms = [
    ["--ref", "api", ...absent],
    ["--run-id", "turn-1", ...absent],
    ["--ref", " ", "--run-id", "turn-1", ...absent],
    [...item, "--plans-dir", "boards"],
    [...item, ...absent, "--plans-dir", "boards"],
    [...item, ...absent, "--plan", "p.md"],
    [...item, ...absent, "--base", "HEAD"],
    [...item, ...absent, "--available", "@offers"],
    [...item, ...absent, "--override", "codex:engine-b@high", "--reason", "x"],
  ];
  for (const form of forms) assert.equal(defers(b, [...roles.implementer, ...form]), reason);
  const coordinator = ["--role", "orchestrator", "--coordination", "1", "--available", "a:b"];
  assert.equal(defers(b, [...coordinator, ...item, ...absent]), reason);
  execFileSync("mkfifo", [join(b.work, "fifo")]);
  for (const path of ["absent", "boards", "fifo", "./alt.yaml"])
    defers(b, [...roles.implementer, ...item, "--catalog", path]);
  execFileSync("mkfifo", [local(b)]);
  defers(b, plain);
  rmSync(local(b));
  writeFileSync(index(b), gateIndex(forge));
  assert.equal(defers(b, plain), "a pending select gate would resolve");
});

await test("a quota hold with --catalog defers before the lock", (t) => {
  const b = boxed(t);
  const assets = readFileSync(b.env.assetsPath, "utf8");
  const spent = "status: exhausted\n    resets_at: 2099-01-01T00:00:00Z";
  writeFileSync(b.env.assetsPath, assets.replaceAll("status: ok", spent));
  defers(b, plain);
});

await test("a pool with max_concurrent and --catalog defers before the lock", (t) => {
  const b = boxed(t);
  const assets = readFileSync(b.env.assetsPath, "utf8");
  writeFileSync(b.env.assetsPath, assets.replaceAll("status: ok", "max_concurrent: 1"));
  assert.equal(defers(b, plain), "a hold with --catalog needs Python");
  const full = { event: "select", provider: "claude", ref: "busy", ts: new Date().toISOString() };
  writeFileSync(b.ledger, jsonLine(full));
  assert.equal(defers(b, plain), "a hold with --catalog needs Python");
});
