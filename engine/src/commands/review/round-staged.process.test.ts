import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { makeBox, makeRepo, NOW, runPython } from "./cra5a-fixtures.process.test.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";
import { ReviewsLockBudget } from "./reviews-lock.ts";

const { cwd, git, base, head } = makeRepo();
writeFileSync(join(cwd, "a.txt"), "staged\n");
git("add", "a.txt");
const tree = git("write-tree");
const pass = ["--self", "--run-id", "pass"];
const review = [
  "--result",
  "clean",
  "--run-id",
  "r1",
  "--dirty",
  "--evidence",
  "ci",
  "--base",
  base,
  "--head",
];
const forge = "github.com/acme/widget#42";
const ledgerRows = (file: string) =>
  readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const { idempotency_key: _key, ...row } = JSON.parse(line) as Record<string, unknown>;
      return row;
    });

// A refusal must precede the record lock and adapter. Accepted passes store HEAD, never a staged candidate.
for (const [name, flags, rc] of [
  ["staged checkout", pass, 0],
  ["dirty pass", [...pass, "--dirty"], 1],
  ["tree pass", [...pass, "--base", base, "--head", tree], 1],
  ["rebase pass", [...pass, "--rebase-from", head], 1],
  ["merge pass", [...pass, "--merge-from", head], 1],
  ["dirty tree", [...review, tree], 1],
  ["dirty commit", [...review, head], 0],
  ["dirty shadow", [...review, head], 0],
] as const) {
  void test("staged review: " + name, () => {
    const shadow = name === "dirty shadow";
    const seed = shadow
      ? JSON.stringify({
          event: "review-round",
          ref: "#42",
          repo: "other",
          role: "reviewer",
          result: "clean",
          run_id: "prev",
          ts: NOW,
        }) + "\n"
      : "";
    const { env, assets, tsLedger, pyLedger } = makeBox("", seed);
    const args = (ledger: string) => [
      "--ref",
      shadow ? "#42" : forge,
      ...flags,
      "--repo-dir",
      cwd,
      "--assets",
      assets,
      "--now",
      NOW,
      "--ledger",
      ledger,
    ];
    const py = runPython(cwd, args(pyLedger), env);
    assert.equal(py.rc, rc, py.stdout);
    const bin = process.env["ROUND_BINARY"];
    const run = () => {
      if (bin === undefined) return runReviewRoundCommand(args(tsLedger), { cwd, env });
      const got = spawnSync(bin, ["review-round", ...args(tsLedger)], {
        env: { ...env, AO_ALLOW_PYTHON: "0", AO_ENGINE: "ts" },
        cwd,
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      });
      return {
        status: "handled" as const,
        exitCode: got.status,
        stdout: got.stdout,
        stderr: got.stderr,
      };
    };
    const result = run();
    assert.equal(result.status, "handled", JSON.stringify(result));
    assert.equal(result.exitCode, rc, result.stdout);
    assert.equal(result.stdout.replaceAll(tsLedger, pyLedger), py.stdout);
    const lineage = "lineage: v1 r1 without cross-PR lineage (AO_NO_DAEMON=1 turns lineage off)\n";
    assert.equal(result.stderr.replace(lineage, ""), py.stderr);
    assert.deepEqual(ledgerRows(tsLedger), ledgerRows(pyLedger));
    if (rc === 1) assert.equal(existsSync(tsLedger + ".reviews.lock.sqlite"), false);
  });
}

void test("a foreign commit arriving at the reviews lock prevents the append", (t) => {
  const repo = makeRepo();
  const sha = repo.git("commit-tree", repo.git("write-tree"), "-m", "other work");
  const object = join(repo.cwd, ".git", "objects", sha.slice(0, 2), sha.slice(2));
  const seed =
    JSON.stringify({
      event: "review-round",
      repo: "other",
      ref: "topic",
      head: sha,
      run_id: "old",
      result: "clean",
    }) + "\n";
  const { env, assets, tsLedger, pyLedger } = makeBox("", seed);
  const args = (ledger: string) => [
    "--ref",
    "topic",
    ...pass,
    "--repo-dir",
    repo.cwd,
    "--now",
    NOW,
    "--assets",
    assets,
    "--ledger",
    ledger,
  ];
  renameSync(object, object + ".pending");
  let arrived = false;
  const lock = t.mock.method(ReviewsLockBudget.prototype, "lock");
  lock.mock.mockImplementationOnce(function <T>(
    this: ReviewsLockBudget,
    file: string,
    work: () => T,
  ) {
    if (!arrived && file.endsWith(".reviews.lock.sqlite")) {
      renameSync(object + ".pending", object);
      arrived = true;
    }
    lock.mock.restore();
    return this.lock(file, work);
  });
  const result = runReviewRoundCommand(args(tsLedger), { cwd: repo.cwd, env });
  assert.equal(arrived, true);
  assert.deepEqual(result, { status: "defer", reason: "review inputs changed" });
  assert.equal(readFileSync(tsLedger, "utf8"), seed);
  // A fresh oracle call after the handoff sees the incoming commit and must hold.
  const py = runPython(repo.cwd, args(pyLedger), env);
  assert.equal(py.rc, 3, py.stdout);
  assert.equal(readFileSync(pyLedger, "utf8"), seed);
});

for (const dirty of [false, true]) {
  void test("target warnings precede shared commit diagnostics, dirty=" + String(dirty), () => {
    const seed =
      JSON.stringify({
        event: "review-round",
        repo: "other",
        ref: "topic",
        run_id: "r0",
        role: "reviewer",
        result: "clean",
        head,
      }) + "\n";
    const { env, assets, tsLedger, pyLedger } = makeBox("", seed);
    const args = (ledger: string) => [
      "--ref",
      "topic",
      "--run-id",
      "r1",
      "--result",
      "clean",
      "--base",
      base.slice(0, 10),
      "--head",
      dirty ? tree : head,
      ...(dirty ? ["--dirty"] : []),
      "--evidence",
      "ci",
      "--repo-dir",
      cwd,
      "--assets",
      assets,
      "--ledger",
      ledger,
    ];
    const py = runPython(cwd, args(pyLedger), env);
    assert.ok(
      py.stdout.startsWith("warning: target ") && py.stdout.includes("\nverified projects:"),
    );
    const got = runReviewRoundCommand(args(tsLedger), { cwd, env });
    assert.equal(got.status, "handled");
    assert.equal(got.stdout.replaceAll(tsLedger, pyLedger), py.stdout);
    assert.equal(got.exitCode, py.rc);
    assert.equal(readFileSync(tsLedger, "utf8"), seed);
  });
}

for (const flags of [
  ["--result", "clean", "--merge-from", base + ".." + head],
  ["--result", "clean", "--resolves", "1"],
  ["--result", "design-gap", "--finding-class", "security=2"],
  ["--result", "regression"],
  ["--result", "findings"],
  [],
]) {
  void test(
    "delegate dirty advisory or escalation before Git and locking: " + flags.join(" "),
    () => {
      const { env, assets, tsLedger, gitCalls } = makeBox();
      const args = [
        "--ref",
        "https://github.com/acme/widget/pull/42",
        "--run-id",
        "r1",
        "--dirty",
        "--base",
        base,
        "--head",
        head,
        "--evidence",
        "ci",
        "--assets",
        assets,
        "--ledger",
        tsLedger,
        ...flags,
      ];
      assert.deepEqual(runReviewRoundCommand(args, { cwd, env }), {
        status: "defer",
        reason: "dirty is not ported",
      });
      assert.deepEqual(gitCalls(), []);
      assert.equal(existsSync(tsLedger + ".reviews.lock.sqlite"), false);
      assert.equal(readFileSync(tsLedger, "utf8"), "");
    },
  );
}

// #618: non-dirty selection binding across ref spellings remains a separate issue.
void test("dirty selection delegates alternate spellings of the dispatched PR before Git", () => {
  const repo = makeRepo();
  const { env, assets, pyLedger, tsLedger, gitCalls } = makeBox(
    "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n",
  );
  const orch = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url);
  const python = (...args: string[]) => {
    const done = spawnSync(
      "python3",
      ["-B", orch.pathname, ...args, "--ledger", pyLedger, "--assets", assets, "--now", NOW],
      {
        cwd: repo.cwd,
        env: { ...env, _AO_HANDED_OFF: "1", AO_OFFLINE: "1" },
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      },
    );
    assert.equal(done.status, 0, done.stdout + done.stderr);
    return done.stdout;
  };
  const range = ["--base", repo.base, "--head", repo.head];
  const picked = python(
    "select",
    "--role",
    "reviewer",
    "--ref",
    forge,
    "--implementer",
    "claude:claude-opus-5-5",
    "--complexity",
    "standard",
    "--risk",
    "low",
    "--available",
    "claude:claude-opus-5-5,codex:gpt-6-2-sol",
    "--run-id",
    "auto",
    ...range,
  );
  const selection = picked.split(" --selection ")[1]?.slice(0, 32);
  assert.ok(selection !== undefined && selection.length === 32, picked);
  const observed = join(repo.cwd, "seen.json");
  writeFileSync(
    observed,
    JSON.stringify({
      provider: "codex",
      model: "gpt-6-2-sol",
      effort: "low",
      service_tier: "default",
    }),
  );
  python(
    "dispatch-check",
    "--ref",
    forge,
    "--selection",
    selection,
    "--observed",
    observed,
    "--worker-run",
    "w1",
  );
  const seed = readFileSync(pyLedger, "utf8");
  writeFileSync(tsLedger, seed);
  for (const ref of ["https://github.com/acme/widget/pull/42", "acme/widget#42"]) {
    const args: string[] = [
      "--ref",
      ref,
      ...range,
      "--dirty",
      "--result",
      "clean",
      "--selection",
      selection,
      "--implementer",
      "claude:claude-opus-5-5@high",
      "--evidence",
      "ci",
    ];
    writeFileSync(pyLedger, seed);
    python("review-round", ...args);
    assert.ok(ledgerRows(pyLedger).some((row) => row.event === "review-round"));
    const calls = gitCalls();
    assert.deepEqual(
      runReviewRoundCommand([...args, "--assets", assets, "--ledger", tsLedger, "--now", NOW], {
        cwd: repo.cwd,
        env,
      }),
      { status: "defer", reason: "dirty is not ported" },
    );
    assert.deepEqual(gitCalls(), calls);
    assert.equal(readFileSync(tsLedger, "utf8"), seed);
    assert.equal(existsSync(tsLedger + ".reviews.lock.sqlite"), false);
  }
});
