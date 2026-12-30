// PR 5b-2 differential parity tests (`AO_ALLOW_PYTHON=0` vs Python) for `round-admission.ts` Part 2:
// mixed review ref spellings, URL/forge matching, UTF-8 projects, cap_cycle, parentPointers,
// linked obligation fields, MalformedRowError under inspectsTarget, and disjoint cross-project rows.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { runNodePorted } from "../../slice-router/wire-node.ts";
import {
  ALIAS_CANON,
  makeBox,
  makeRepo,
  NOW,
  pinUuid,
  runPython,
} from "./cra5a-fixtures.process.test.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

const CANON = "github.com/acme/widget#42";
const URL_REF = "https://github.com/acme/widget/pull/42";
const PROOF = {
  version: 1,
  kind: "pr",
  authority: "github.com",
  repo_path: "acme/widget",
  item_id: "42",
  proof: { fetch: "github.com/acme/widget" },
};

function stripKeys(jsonl: string): string {
  return jsonl
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => {
      const { idempotency_key: _k, ...rest } = JSON.parse(l) as Record<string, unknown>;
      return JSON.stringify(rest);
    })
    .join("\n");
}

function assertParity(
  t: TestContext,
  opts: {
    assets?: string;
    seed?: readonly object[];
    args: readonly string[];
    repoName?: string;
    expectSafeRef?: boolean;
  },
) {
  pinUuid(t);
  const { cwd, base, head } = makeRepo();
  if (opts.repoName !== undefined)
    writeFileSync(join(cwd, "AGENTS.md"), `## Orchestration\n- Repo-name: ${opts.repoName}\n`);
  const seedText = (opts.seed ?? []).map((r) => JSON.stringify(r) + "\n").join("");
  const { env, assets, tsLedger } = makeBox(opts.assets ?? "", seedText);
  const expand = (s: string) => (s === "<BASE>" ? base : s === "<HEAD>" ? head : s);
  const argv = [
    ...opts.args.map(expand),
    "--repo-dir",
    cwd,
    "--assets",
    assets,
    "--ledger",
    tsLedger,
    "--now",
    NOW,
  ];
  const py = runPython(cwd, argv, env);
  const expected = readFileSync(tsLedger, "utf8");
  writeFileSync(tsLedger, seedText);
  const ts = runReviewRoundCommand(argv, { cwd, env: { ...env, AO_ALLOW_PYTHON: "0" } });
  assert.equal(ts.status, "handled", JSON.stringify({ py, ts }));
  assert.equal(ts.exitCode, py.rc, JSON.stringify({ py, ts }));
  const normalize = (s: string) =>
    opts.expectSafeRef === true
      ? s.replaceAll("--ref https:-github.com-acme-widget-pull-42", `--ref ${URL_REF}`)
      : s;
  assert.equal(ts.stdout, normalize(py.stdout));
  assert.equal(stripKeys(readFileSync(tsLedger, "utf8")), stripKeys(expected));
  return { py, ts, ledger: readFileSync(tsLedger, "utf8"), cwd, env, argv };
}

for (const [label, seedRef, reqRef] of [
  ["canonical -> URL", CANON, URL_REF],
  ["URL -> canonical", URL_REF, CANON],
] as const) {
  for (const [mode, extra] of [
    ["self", ["--self", "--run-id", "s2"]],
    [
      "round",
      [
        "--run-id",
        "r2",
        "--result",
        "clean",
        "--base",
        "<BASE>",
        "--head",
        "<HEAD>",
        "--evidence",
        "ev",
      ],
    ],
    ["cap", ["--cap"]],
    ["brief", ["--brief"]],
  ] as const) {
    void test(`mixed forge ref parity (${label}) on --${mode}`, (t) => {
      const seedProof = seedRef.includes("://")
        ? { ...PROOF, proof: { fetch: "github.com/acme/widget", route: "pull" } }
        : PROOF;
      const seedRow = {
        event: mode === "self" ? "self-review" : "review-round",
        repo: "canon",
        ref: seedRef.includes("://") ? "https:-github.com-acme-widget-pull-42" : seedRef,
        run_id: "r0",
        result: "findings",
        ref_identity: seedProof,
        ts: "2026-12-26T09:00:00Z",
      };
      const out = assertParity(t, {
        assets: ALIAS_CANON,
        seed: [seedRow],
        args: ["--ref", reqRef, ...extra],
        expectSafeRef: seedRef === URL_REF && mode === "cap",
      });
      if (mode === "self") {
        assert.ok(out.py.stdout.includes("self-review: 2/2"), out.py.stdout);
        assert.ok(out.py.stdout.includes("current=distinct shadow=same"), out.py.stdout);
        assert.ok(out.ledger.includes('"ref_shadow"'), out.ledger);
      } else if (mode === "cap") {
        assert.ok(out.py.stdout.includes("(1/3)"), out.py.stdout);
        assert.ok(out.py.stdout.includes("current=distinct shadow=same"), out.py.stdout);
      }
    });
  }
}

void test("wire-node + keyed-stands consumer handles mixed spellings under AO_ALLOW_PYTHON=0", async (t) => {
  pinUuid(t);
  const { cwd } = makeRepo();
  const seed =
    JSON.stringify({
      event: "self-review",
      repo: "widget",
      ref: CANON,
      run_id: "s1",
      ref_identity: PROOF,
      ts: "2026-12-26T09:00:00Z",
    }) + "\n";
  const { env, assets, tsLedger } = makeBox("", seed);
  const args = [
    "--ref",
    URL_REF,
    "--self",
    "--run-id",
    "s2",
    "--repo-dir",
    cwd,
    "--assets",
    assets,
    "--ledger",
    tsLedger,
    "--now",
    NOW,
  ];
  const py = runPython(cwd, args, env);
  const pyLedger = readFileSync(tsLedger, "utf8");
  writeFileSync(tsLedger, seed);
  let stdout = "";
  let stderr = "";
  const exitCode = await runNodePorted(["review-round", ...args], {
    defaultEngine: "ts",
    allowPython: false,
    cwd,
    env: { ...env, AO_ALLOW_PYTHON: "0" },
    stdout: (s) => (stdout += s),
    stderr: (s) => (stderr += s),
    follow: new Map(),
    beforeRun: () => ({ status: "run", argv: ["review-round", ...args], pythonPrefix: undefined }),
  });
  assert.equal(exitCode, py.rc);
  assert.equal(stdout, py.stdout);
  assert.equal(stderr, "");
  assert.equal(stripKeys(readFileSync(tsLedger, "utf8")), stripKeys(pyLedger));
});

void test("UTF-8 ledger project, cap_cycle, parentPointers, and linked obligations match Python", (t) => {
  const utf8Row = {
    event: "review-round",
    repo: "café",
    ref: "tâche-1",
    run_id: "r0",
    result: "clean",
    cap_cycle: "cyc-1",
    parent_row_id: "p0",
    obligation: "ob-1",
    ref_identity: { version: 1, kind: "local", namespace: "café", local_id: "tâche-1" },
    ts: "2026-12-26T09:00:00Z",
  };
  for (const extra of [["--self", "--run-id", "s1"], ["--cap"], ["--brief"]] as const) {
    assertParity(t, {
      repoName: "café",
      seed: [utf8Row],
      args: ["--ref", "tâche-1", ...extra],
    });
  }
});

void test("MalformedRowError under --brief holds natively matching Python", () => {
  const { cwd } = makeRepo();
  const seed = "{bad json\n";
  const { env, assets, tsLedger } = makeBox("", seed);
  const args = [
    "--ref",
    "topic",
    "--brief",
    "--repo-dir",
    cwd,
    "--assets",
    assets,
    "--ledger",
    tsLedger,
    "--now",
    NOW,
  ];
  const py = runPython(cwd, args, env);
  assert.equal(py.rc, 3, py.stdout);
  const ts = runReviewRoundCommand(args, { cwd, env: { ...env, AO_ALLOW_PYTHON: "0" } });
  assert.equal(ts.status, "handled", JSON.stringify(ts));
  assert.equal(ts.exitCode, py.rc);
  assert.equal(ts.stdout, py.stdout);
  assert.equal(readFileSync(tsLedger, "utf8"), seed);
});
