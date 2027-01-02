import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { testCliEntry } from "../../../tooling/test-cli-entry.ts";
import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { makeBox, makeRepo, NOW, runPython, TEMP } from "./cra5a-fixtures.process.test.ts";

const remote = join(TEMP, "remote.git");
const { cwd, git, base, head } = makeRepo({ remote, noRemoteHead: true });
git("init", "--bare", "-b", "main", remote);
git("push", "origin", base + ":refs/heads/main");
function commit(file: string, text: string) {
  writeFileSync(join(cwd, file), text);
  git("add", file);
  git("commit", "-m", text);
  return git("rev-parse", "HEAD");
}
const changed = commit("a.txt", "3\n");
git("checkout", "--detach", base);
const moved = commit("b.txt", "other\n");
const rebased = commit("a.txt", "2\n");
const rows = (path: string) =>
  readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => {
      const { idempotency_key: _key, ...row } = JSON.parse(line) as Record<string, unknown>;
      return row;
    });

function reviewFlags(second: string, links: string) {
  return [
    ...(second === "findings" ? ["--finding-class", "other=1"] : []),
    ...(links === "delta" || links === "both" ? ["--delta-from", head] : []),
    ...(links === "resolves" || links === "both" ? ["--resolves", "r1"] : []),
  ];
}

function assertSelfShortRefHold(opts: {
  exe: string;
  native: string | undefined;
  cliArgs: readonly string[];
  env: Record<string, string>;
  pyLedger: string;
  before: Buffer;
  index: string;
  gates: Buffer | undefined;
  beforeFiles: readonly string[];
  result: ReturnType<typeof spawnSync>;
}) {
  // D-3391-review-round-short-ref: prior self-review is neither review-round nor review-cap.
  const quote = (useDir: string, useRef: string) =>
    opts.cliArgs.map((a, i) => (i === 1 ? useDir : i === 5 ? useRef : shellQuote(a))).join(" ");
  const expectedHold =
    "action: hold review-round; PR-1 names no verified repository, so no later command could match its review rows; " +
    `nothing was written; no fetch remote of ${shellQuote(cwd)} names its repository; ` +
    "use the --ref you run with in select, dispatch-check and land-check too; " +
    `for local work without a pull request run orch.py review-round ${quote(shellQuote(cwd), "item-1")} or, ` +
    "for a pull request set CHECKOUT to a checkout with its fetch remote and FULL_REF to its URL or " +
    `github.com/OWNER/REPO#1, then run orch.py review-round ${quote('"${CHECKOUT:?}"', '"${FULL_REF:?}"')}\n`;
  assert.equal(opts.result.status, 3, String(opts.result.stderr));
  assert.equal(opts.result.stderr, "");
  assert.equal(opts.result.stdout, expectedHold);
  assert.deepEqual(readFileSync(opts.pyLedger), opts.before);
  assert.equal(existsSync(opts.index), opts.gates !== undefined);
  if (opts.gates) assert.deepEqual(readFileSync(opts.index), opts.gates);
  assert.deepEqual(readdirSync(dirname(opts.pyLedger)).sort(), opts.beforeFiles);
  // Execute the printed local repair command (`--ref item-1`) and verify charge_v1 === 1.
  const repairArgs = opts.cliArgs.map((a, i) => (i === 5 ? "item-1" : a));
  const repair = spawnSync(
    opts.exe,
    [...(opts.exe === opts.native ? [] : [testCliEntry()]), "review-round", ...repairArgs],
    { cwd, env: { ...opts.env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" }, encoding: "utf8" },
  );
  assert.equal(repair.status, 0, repair.stderr);
  assert.ok(repair.stdout.includes("round: 1/3 for item-1"), repair.stdout);
  assert.equal(rows(opts.pyLedger).find((r) => r.run_id === "r2")?.charge_v1, 1);
}

for (const [
  ref,
  first,
  start,
  tip,
  readable,
  charge,
  seedReadable = readable,
  second = "clean",
  links = "none",
] of [
  ["PR-1", "findings", base, head, true, 1],
  ["PR-1", "clean", base, head, false, 1],
  ["PR-1", "findings", base, head, false, 1, true],
  ["PR-1", "findings", base, changed, false, 1],
  ["PR-1", "clean", moved, rebased, true, 1],
  ["feature", "findings", moved, rebased, true, 0],
  ["feature", "clean", base, head, false, 0],
  ["PR-1", "self", base, head, true, 1],
  ["PR-1", "clean", base, head, true, 1, true, "findings"],
  ["PR-1", "findings", base, head, true, 1, true, "findings"],
  ["PR-1", "findings", base, head, true, 1, true, "clean", "resolves"],
  ["PR-1", "clean", base, changed, true, 1, true, "findings", "delta"],
  ["PR-1", "findings", base, changed, true, 1, true, "clean", "both"],
  ["PR-1", "findings", base, changed, true, 1, true, "findings", "both"],
  ["github.com/acme/widget#1", "findings", moved, rebased, true, 0],
  ["github.com/acme/widget#1", "self", base, head, true, 1],
] as const) {
  void test(`round charge for ${ref}, ${first}, ${tip === head ? "same" : tip === changed ? "changed" : "rebased"}, readable=${readable}, ${second}, ${links}`, () => {
    const verified = ref === "github.com/acme/widget#1";
    const origin = verified ? "https://github.com/acme/widget.git" : remote;
    if (verified) git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    git("remote", "set-url", "origin", seedReadable ? origin : remote + ".missing");
    const { env, assets, pyLedger } = makeBox(
      "version: 1\nproviders:\n  - id: codex\n    status: ok\n  - id: claude\n    status: ok\n",
    );
    env.GIT_ALLOW_PROTOCOL = "file";
    const common = [
      "--repo-dir",
      cwd,
      "--repo-name",
      "widget",
      "--ref",
      ref,
      "--assets",
      assets,
      "--now",
      NOW,
    ];
    const identity = [
      "--reviewer",
      "codex:gpt-6.3-astra@medium",
      "--implementer",
      "claude:claude-opus-5-6@medium",
    ];
    const seed = runPython(
      cwd,
      [
        ...common,
        "--ledger",
        pyLedger,
        "--run-id",
        "r1",
        ...(first === "self"
          ? ["--self"]
          : [
              ...identity,
              "--base",
              base,
              "--head",
              head,
              "--result",
              first,
              "--evidence",
              "ev1",
              ...(first === "findings" ? ["--finding-class", "other=1"] : []),
            ]),
      ],
      env,
    );
    assert.equal(seed.rc, 0, seed.stdout);
    git("remote", "set-url", "origin", readable ? origin : remote + ".missing");
    const before = readFileSync(pyLedger);
    if (first !== "self")
      assert.equal(rows(pyLedger)[0]?.version_target !== undefined, seedReadable);
    if (verified)
      assert.equal((rows(pyLedger)[0]?.ref_identity as { kind: string } | undefined)?.kind, "pr");
    const index = pyLedger + ".gates.json";
    const gates = existsSync(index) ? readFileSync(index) : undefined;
    const args = [
      ...common,
      ...identity,
      "--run-id",
      "r2",
      "--base",
      start,
      "--head",
      tip,
      "--result",
      second,
      ...reviewFlags(second, links),
      "--evidence",
      "ev2",
    ];
    const py = runPython(cwd, [...args, "--ledger", pyLedger], env);
    assert.equal(py.rc, 0, py.stdout);
    const expected = rows(pyLedger);
    assert.equal(
      expected.find((r) => r.run_id === "r2")?.charge_v1,
      charge,
      JSON.stringify(expected),
    );
    const native = process.env.AO_TEST_NATIVE_BIN;
    const isShortRefHold = ref === "PR-1" && first === "self";
    for (const exe of native !== undefined ? [process.execPath, native] : [process.execPath]) {
      writeFileSync(pyLedger, before);
      if (gates) writeFileSync(index, gates);
      else rmSync(index, { force: true });
      const ledgerDir = dirname(pyLedger);
      const beforeFiles = readdirSync(ledgerDir).sort();
      const cliArgs = [...args, "--ledger", pyLedger];
      const result = spawnSync(
        exe,
        [...(exe === native ? [] : [testCliEntry()]), "review-round", ...cliArgs],
        { cwd, env: { ...env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" }, encoding: "utf8" },
      );
      if (isShortRefHold) {
        assertSelfShortRefHold({
          exe,
          native,
          cliArgs,
          env,
          pyLedger,
          before,
          index,
          gates,
          beforeFiles,
          result,
        });
        continue;
      }
      assert.equal(result.status, py.rc, result.stderr);
      assert.equal(result.stdout, py.stdout);
      assert.deepEqual(rows(pyLedger), expected);
    }
  });
}
