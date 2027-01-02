import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { flock } from "../idempotency-admission.ts";
import { fileFlock, receiptBackend } from "../idempotency-store.ts";
import { approved, PROVEN } from "./stages.ts";
import { invocation } from "./wire-root.ts";

type Form = { args: string[]; stage?: number; launcher?: true | "handled" | "fallback" };
const fixture = new URL("./host-shape/must-answer.json", import.meta.url);

await test("hybrid approves exactly stage 1 and proven commands", () => {
  const forms = JSON.parse(readFileSync(fixture, "utf8")) as Form[];
  const proven = new Set([
    "check",
    "item",
    "log",
    "dispatch-check",
    "snapshot",
    "select",
    "scope",
    "review-round",
  ]);
  for (const { args, stage, launcher } of forms)
    assert.equal(
      approved(args),
      stage === 1 || (proven.has(args[0] ?? "") && launcher !== "fallback"),
      args.join(" "),
    );
  for (const args of [
    ["check"],
    ["check", "--full"],
    ["item", "p.md", "a", "--state", "done"],
    ["log", "--event", "select"],
    ["dispatch-check", "--help"],
    ["dispatch-check", "--ref", "github.com/o/r#1", "--selection", "sel-1", "--final-review"],
    ["select", "--complexity", "standard", "--risk", "low"],
    ["scope", "--base", "main"],
    ["review-round", "--help"],
    ["review-round", "--self", "--ref", "PR-1", "--run-id", "s1"],
    [
      "review-round",
      "--ref",
      "PR-1",
      "--run-id",
      "r1",
      "--base",
      "abc",
      "--head",
      "def",
      "--result",
      "clean",
      "--ledger",
      "/tmp/ledger.jsonl",
    ],
    ["review-round", "--ref", "PR-1", "--le", "/tmp/ledger.jsonl"],
    ["review-round", "--ref", "PR-1", "--ledger=/tmp/ledger.jsonl"],
    invocation(["--harness", "t3", "review-round", "--ref", "PR-1", "--ledger", "/tmp/l"], {}).argv,
  ])
    assert.equal(approved(args), true, args.join(" "));
  assert.deepEqual([...PROVEN], [...proven]);
});

await test("an unknown command or form is not approved", () => {
  for (const args of [
    [],
    ["constructor"],
    ["__proto__"],
    ["policy", "--ch"],
    ["policy", "--check=yes"],
    ["operator-turn"],
    ["operator-turn", "--resource", "status", "acquire"],
    ["review-round", "--la"],
    ["review-round", "--lan"],
    ["review-round", "--land"],
    ["review-round", "--la=1"],
    ["review-round", "--la="],
    ["review-round", "--lan=true"],
    ["review-round", "--land=1"],
    ["review-round", "--land="],
    ["review-round", "--repo", "demo", "--ref", "PR-1", "--la"],
    ["review-round", "--la", "--repo", "demo", "--ref", "PR-1"],
    ["review-round", "extra", "--land", "--ref", "PR-1"],
    ["review-round", "--ref", "PR-1", "--lan", "extra"],
    ["review-round", "--ref", "PR-1", "--", "--land"],
    ["review-round", "--ref", "PR-1", "--", "--la"],
    invocation(["--harness", "t3", "review-round", "--la", "--ref", "PR-1"], {}).argv,
    invocation(["--harness=t3", "review-round", "--land", "--ref", "PR-1"], {}).argv,
    invocation(["--har", "codex", "review-round", "--lan=x", "--ref", "PR-1"], {}).argv,
    invocation(["--harness=t3", "review-round", "--repo", "demo", "--la=1", "--ref", "PR-1"], {})
      .argv,
  ])
    assert.equal(approved(args), false, args.join(" "));
});

await test("Control 7 inertia: land-check stays outside hybrid, SQLite receipts stay inert on fileFlock, flock stays active", () => {
  assert.equal(PROVEN.has("land-check"), false);
  for (const args of [
    ["land-check"],
    ["land-check", "--help"],
    ["land-check", "--ref", "item-7", "--risk", "low"],
    ["land-check", "--plan", "--ref", "item-7", "--risk", "low"],
  ])
    assert.equal(approved(args), false, args.join(" "));

  assert.equal(receiptBackend({}), fileFlock);
  assert.equal(receiptBackend({ AO_IDEMPOTENCY_BACKEND: "file-flock" }), fileFlock);
  const wireNode = readFileSync(new URL("./wire-node.ts", import.meta.url), "utf8");
  const rpcGates = readFileSync(new URL("./rpc-gates.ts", import.meta.url), "utf8");
  assert.equal(wireNode.includes("fileFlock"), true);
  assert.equal(wireNode.includes("sqliteReceipts"), false);
  assert.equal(wireNode.includes("receiptBackend"), false);
  assert.equal(rpcGates.includes("fileFlock"), true);
  assert.equal(rpcGates.includes("sqliteReceipts"), false);
  assert.equal(rpcGates.includes("receiptBackend"), false);

  assert.equal(flock, "/usr/bin/flock");
  const nodeLocks = readFileSync(
    new URL("../commands/landing/forge/node-locks.ts", import.meta.url),
    "utf8",
  );
  assert.equal(nodeLocks.includes("Python takes this landing lock with flock"), true);
});
