// Differential test of `_orch_command` against the Python oracle, centred on the canonical `--ref`
// restore of #1591: namespaces with and without `://` refs, argument lists that name the ledger key
// (computed on each side by its own `_clean_ref`) and the preserved options.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import fc from "fast-check";

import { cleanRef } from "../../projection/clean-ref.ts";
import { orchCommand } from "./entry.ts";

const root = resolve(fileURLToPath(new URL("../../../../", import.meta.url)));
const reference = String.raw`
import argparse, json, sys
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch

def run(op):
    ns, command, args, preserve = op
    key = orch._clean_ref(ns["ref"]) if isinstance(ns.get("ref"), str) else "no-key"
    values = [key if value == "<KEY>" else value for value in args]
    try:
        return ["ok", orch._orch_command(argparse.Namespace(**ns), command, *values, preserve=tuple(preserve))]
    except Exception as exc:
        return ["crash", type(exc).__name__]

print(json.dumps([run(op) for op in json.load(sys.stdin)]))
`;

type Op = readonly [Record<string, unknown>, string, readonly string[], readonly string[]];

function python(ops: readonly Op[]): unknown[] {
  const result = spawnSync("python3", ["-c", reference], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", AO_NO_DAEMON: "1", PYTHONIOENCODING: "utf-8" },
    input: JSON.stringify(ops),
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as unknown[];
}

function local([ns, command, args, preserve]: Op): unknown {
  const ref = ns["ref"];
  const key = typeof ref === "string" ? cleanRef(ref) : "no-key";
  const values = args.map((value) => (value === "<KEY>" ? (key ?? "item") : value));
  try {
    return ["ok", orchCommand(ns, command, values, preserve)];
  } catch {
    return ["crash"];
  }
}

const pick = <T>(...values: T[]) => fc.constantFrom(...values);
const REFS = [
  "https://github.com/example/project/pull/123",
  "https://gitlab.example:8443/group/sub/repo/-/merge_requests/7",
  " https://github.com/o/r/pull/9 ",
  "git://host/a b",
  "c://host/item-9/",
  "a://",
  "://",
  "https://" + "x".repeat(80),
  "https://github.com/o/r/pull/9\n",
  "PR-7",
  "github.com/o/r#12",
  "",
];
const nsArb = fc.record(
  {
    ref: pick<unknown>(...REFS, 7, null),
    ledger: pick("l.jsonl", "a b.jsonl"),
    repo: pick("/work"),
    _repo_spelling: pick<unknown>(".", 7),
    current_harness: pick("", "codex"),
  },
  { requiredKeys: ["ref"] },
);
const tokenArb = pick(
  "--ref",
  "<KEY>",
  "PR-7",
  "--base",
  "a".repeat(40),
  "--done=r1",
  "--done",
  "it's",
);
const opArb: fc.Arbitrary<Op> = fc.tuple(
  nsArb,
  pick("land-check", "review-round", "dispatch-check", "followups"),
  fc.array(tokenArb, { maxLength: 7 }),
  fc.subarray(["ref", "repo", "ledger"]),
);
const FIXED: Op[] = REFS.map((ref) => [{ ref }, "review-round", ["--ref", "<KEY>"], []]);

void test("orchCommand matches _orch_command, canonical --ref included (#1591)", () => {
  const ops = [...FIXED, ...fc.sample(opArb, { numRuns: 600, seed: 1591 })];
  const want = python(ops);
  ops.forEach((op, index) => {
    assert.deepEqual(local(op), want[index], JSON.stringify(op));
  });
});
