// #617 Wave 6 RR-1: `review-round --help` and cross-project admission, each against orch.py.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { ALIAS_CANON, makeBox, makeRepo, NOW, runPython } from "./cra5a-fixtures.process.test.ts";
import { nodeRoundPorts } from "./node-round-ports.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

const ORCH = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url);
const repo = makeRepo({ remote: "https://github.com/acme/widget.git" });
const base = repo.git("rev-parse", "HEAD~1");
const head = repo.git("rev-parse", "HEAD");

for (const flag of ["--help", "-h"]) {
  void test(`review-round ${flag} prints argparse's help`, () => {
    const { env } = makeBox();
    const python = spawnSync("python3", ["-B", ORCH.pathname, "review-round", flag], {
      cwd: repo.cwd,
      env: { ...env, _AO_HANDED_OFF: "1" },
      encoding: "utf8",
    });
    const result = runReviewRoundCommand([flag], { cwd: repo.cwd, env });
    assert.deepEqual(result, {
      status: "handled",
      exitCode: python.status,
      stdout: python.stdout,
      stderr: python.stderr,
    });
    assert.equal(python.status, 0);
  });
}

type Row = Record<string, unknown>;
const foreign: Row = {
  event: "review-round",
  repo: "zzz",
  ref: "item-7",
  run_id: "r0",
  role: "reviewer",
  result: "clean",
  ts: "2026-12-25T09:00:00+00:00",
};
const identity = (namespace: string): Row => ({
  version: 1,
  kind: "local",
  namespace,
  local_id: "item-7",
});
const jsonl = (rows: readonly Row[]): string => rows.map((r) => JSON.stringify(r) + "\n").join("");
const written = (path: string): Row[] =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const { idempotency_key: _key, ...row } = JSON.parse(line) as Row;
      return row;
    });

const modes = {
  self: ["--self", "--run-id", "s1"],
  round: ["--run-id", "x1", "--result", "clean"],
  cap: ["--cap"],
};
const argv = (mode: readonly string[], assets: string, ledger: string): string[] => [
  "--ref",
  "item-7",
  ...mode,
  "--repo-dir",
  repo.cwd,
  "--assets",
  assets,
  "--ledger",
  ledger,
  "--now",
  NOW,
];

const disjoint: Record<string, readonly Row[]> = {
  "a foreign review round": [foreign],
  "a repo differing in case": [{ ...foreign, repo: "Widget" }],
  "a missing foreign commit": [{ ...foreign, head: "a".repeat(40) }],
  "a foreign row with its own local identity": [{ ...foreign, ref_identity: identity("zzz") }],
  "foreign rows of two projects": [
    foreign,
    { ...foreign, repo: "yyy", event: "select", role: "implementer" },
  ],
  "a foreign row with a ref shadow": [{ ...foreign, ref_shadow: [] }],
  "a foreign row with an unknown field": [{ ...foreign, obligation_id: "o" }],
  "a foreign review cap": [{ ...foreign, event: "review-cap" }],
  "a foreign row with an external identity": [
    { ...foreign, ref_identity: { ...identity("zzz"), external: "unverified" } },
  ],
};
for (const [name, rows] of Object.entries(disjoint)) {
  for (const [mode, args] of Object.entries(modes)) {
    void test(`${name} is admitted on ${mode} as Python admits it`, () => {
      const box = makeBox("", jsonl(rows));
      const python = runPython(repo.cwd, argv(args, box.assets, box.pyLedger), box.env);
      const result = runReviewRoundCommand(argv(args, box.assets, box.tsLedger), {
        cwd: repo.cwd,
        env: box.env,
      });
      assert.ok(result.status === "handled", JSON.stringify(result));
      assert.equal(result.exitCode, python.rc);
      // The cap refusal names the ledger it read, and each side has its own.
      const own = (text: string) =>
        text.replaceAll("py.jsonl", "ledger.jsonl").replaceAll("ts.jsonl", "ledger.jsonl");
      assert.equal(own(result.stdout), own(python.stdout));
      // Cross-PR lineage is the engine's own note; the fixture turns it off.
      const note = "lineage: v1 r1 without cross-PR lineage (AO_NO_DAEMON=1 turns lineage off)\n";
      assert.equal(result.stderr, mode === "round" ? note : "");
      assert.deepEqual(written(box.tsLedger), written(box.pyLedger));
    });
  }
}

const { repo: _repo, ...nameless } = foreign;
const held: Record<string, { row: Row; assets?: string }> = {
  "no repo": { row: nameless },
  "an empty repo": { row: { ...foreign, repo: " " } },
  "a path-qualified repo": { row: { ...foreign, repo: "acme/widget" } },
  "an identity of this project": { row: { ...foreign, ref_identity: identity("widget") } },
};
for (const [name, { row, assets = "" }] of Object.entries(held)) {
  for (const [mode, args] of Object.entries(modes)) {
    void test(`a same-ref row with ${name} stays Python's on ${mode}, before any write`, () => {
      const box = makeBox(assets, jsonl([row]));
      const before = readdirSync(dirname(box.tsLedger));
      const result = runReviewRoundCommand(argv(args, box.assets, box.tsLedger), {
        cwd: repo.cwd,
        env: box.env,
      });
      assert.equal(result.status, "defer", JSON.stringify(result));
      assert.equal(readFileSync(box.tsLedger, "utf8"), jsonl([row]));
      assert.deepEqual(readdirSync(dirname(box.tsLedger)), before);
    });
  }
}

void test("ports without a prior admission apply the same cross-project rule", () => {
  const hold = (row: Row) => {
    const box = makeBox("", jsonl([row]));
    const a = { ref: "item-7" };
    const ports = nodeRoundPorts(a, { env: box.env, cwd: repo.cwd, print: () => undefined });
    return ports.admissionHold("widget", box.tsLedger);
  };
  assert.equal(hold(foreign), undefined);
  assert.throws(() => hold({ ...foreign, head }), {
    message: "cross-project ref requires Python admission",
  });
});

/** A checkout that committed `Repo-name: zzz` and later renamed itself to `widget`. */
function renamed(options: string = "") {
  const checkout = makeRepo({ remote: "https://github.com/acme/widget.git" });
  const declare = (name: string) => {
    const text = "## Orchestration\n- Repo-name: " + name + "\n" + options;
    writeFileSync(join(checkout.cwd, "AGENTS.md"), text);
    checkout.git("add", "AGENTS.md");
    checkout.git("commit", "-m", "Name project " + name);
  };
  declare("zzz");
  declare("widget");
  return checkout;
}
const named = renamed();
const here = (args: string[]): string[] => args.map((a) => (a === repo.cwd ? named.cwd : a));

for (const [mode, args] of Object.entries({ self: modes.self, round: modes.round })) {
  void test(`a row of a former Repo-name stays Python's on ${mode}, before any write`, () => {
    const box = makeBox("", jsonl([foreign]));
    const python = runPython(named.cwd, here(argv(args, box.assets, box.pyLedger)), box.env);
    assert.equal(python.rc, 3, python.stdout);
    const result = runReviewRoundCommand(here(argv(args, box.assets, box.tsLedger)), {
      cwd: named.cwd,
      env: box.env,
    });
    assert.equal(result.status, "defer", JSON.stringify(result));
    assert.equal(readFileSync(box.tsLedger, "utf8"), jsonl([foreign]));
    assert.equal(readFileSync(box.pyLedger, "utf8"), jsonl([foreign]));
  });

  void test(`a project the checkout never declared is admitted after a rename on ${mode}`, () => {
    const box = makeBox("", jsonl([{ ...foreign, repo: "yyy" }]));
    const python = runPython(named.cwd, here(argv(args, box.assets, box.pyLedger)), box.env);
    const result = runReviewRoundCommand(here(argv(args, box.assets, box.tsLedger)), {
      cwd: named.cwd,
      env: box.env,
    });
    assert.ok(result.status === "handled", JSON.stringify(result));
    assert.equal(result.exitCode, python.rc);
    assert.equal(result.stdout, python.stdout);
    assert.deepEqual(written(box.tsLedger), written(box.pyLedger));
  });
}

void test("a relative --repo-dir reads the policy of the caller's directory", (t) => {
  const limited = renamed(
    '- Review-options: {"max_self_passes": 1, "post_cap_fix_review": "never"}\n',
  );
  const prior = { ...foreign, event: "self-review", repo: "widget", role: "implementer" };
  const box = makeBox("preferences:\n  review:\n    post_cap_fix_review: never\n", jsonl([prior]));
  const call = (ledger: string) =>
    argv(["--self", "--run-id", "s1"], box.assets, ledger).map((a) => (a === repo.cwd ? "." : a));
  const python = runPython(limited.cwd, call(box.pyLedger), box.env);
  // The engine's process sits elsewhere, in a checkout whose policy sets no limit.
  const before = process.cwd();
  process.chdir(repo.cwd);
  t.after(() => process.chdir(before));
  const result = runReviewRoundCommand(call(box.tsLedger), { cwd: limited.cwd, env: box.env });
  assert.ok(result.status === "handled", JSON.stringify(result));
  assert.equal(result.exitCode, python.rc);
  // Run from another directory, the engine's commands name the checkout in full.
  assert.equal(result.stdout.replaceAll(limited.cwd, "."), python.stdout);
  assert.deepEqual(written(box.tsLedger), written(box.pyLedger));
  assert.equal(written(box.tsLedger).length, 1, python.stdout);
});

// A shared commit holds before recording. A missing object is distinct even under a foreign alias.
for (const [name, fields] of Object.entries({
  range: { base, head },
  single: { head },
  candidate: { candidate_parent: head },
  oldRange: { old_head: head, old_base: base, delta_from: head },
  upper: { head: head.toUpperCase() },
  absent: { head: "b".repeat(40) },
  caseAlias: { repo: "Canon" },
  caseOld: { repo: "WIDGET" },
})) {
  for (const [mode, args] of Object.entries(modes)) {
    void test("foreign alias " + name + " on " + mode, () => {
      const seed = jsonl([{ ...foreign, ...fields }]);
      const box = makeBox(ALIAS_CANON + "      zzz: elsewhere\n", seed);
      const py = runPython(repo.cwd, argv(args, box.assets, box.pyLedger), box.env);
      const result = runReviewRoundCommand(argv(args, box.assets, box.tsLedger), {
        cwd: repo.cwd,
        env: box.env,
      });
      assert.equal(result.status, "handled", JSON.stringify(result));
      assert.equal(result.exitCode, py.rc);
      assert.equal(result.stdout.replaceAll(box.tsLedger, box.pyLedger), py.stdout);
      assert.deepEqual(written(box.tsLedger), written(box.pyLedger));
      if (["single", "range", "upper", "candidate", "oldRange"].includes(name)) {
        assert.equal(py.rc, 3);
        assert.ok(py.stdout.includes("canonical project"));
        assert.equal(readFileSync(box.tsLedger, "utf8"), seed);
      }
    });
  }
}
