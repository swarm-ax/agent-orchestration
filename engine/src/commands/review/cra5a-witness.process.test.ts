import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { parseReviewRound } from "../shared/namespace.ts";
import { makeBox, makeRepo, NOW, runPython } from "./cra5a-fixtures.process.test.ts";
import { nodeRoundCapPorts } from "./node-cap-ports.ts";
import { nodeRecordPorts, runNodeRecord } from "./node-record-ports.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";
import { runReviewRound } from "./review-round.ts";
import { admitRound } from "./round-admission.ts";

const numeric = [
  "github.com/acme/widget#1",
  "https://github.com/acme/widget/pull/1",
  "PR-1",
  "#1",
  "1",
];
for (const [prior, incoming] of [
  ["x/pull/./1", numeric],
  ["x/pull/../1", numeric],
  ["a".repeat(60) + "/pull/1", numeric],
  ["b".repeat(57) + "/issues/1", numeric],
  ["c".repeat(58) + "-pull-1", numeric],
  ["x/pulls/./feat-x", ["feat-x"]],
  ["x/pull/../feat-x", ["feat-x"]],
  ["a".repeat(60) + "/pull/feat-x", ["feat-x"]],
  ["c".repeat(58) + "-pull-feat-x", ["feat-x"]],
] as const) {
  void test("raw local witness behind a cleaned label: " + prior, () => {
    const { cwd, base, head } = makeRepo();
    const { tsLedger, assets, env, gitCalls } = makeBox(
      "preferences:\n  review:\n    max_rounds: 1\n    on_cap: ask\n",
    );
    const flags = ["--repo-dir", cwd, "--assets", assets, "--ledger", tsLedger, "--now", NOW];
    const seed = (...mode: string[]) => {
      const py = runPython(cwd, ["--ref", prior, ...mode, ...flags], env);
      assert.equal(py.rc, 0, py.stdout);
    };
    seed("--self", "--run-id", "o1");
    seed("--result", "clean", "--run-id", "o2", "--base", base, "--head", head, "--evidence", "ev");
    const before = readFileSync(tsLedger);
    assert.ok(
      before.includes('"local_id": "' + prior + '"') ||
        before.includes('"local_id":"' + prior + '"'),
    );
    for (const ref of incoming)
      for (const mode of [["--self", "--run-id", "s1"], ["--cap"]]) {
        const args = ["--ref", ref, ...mode, ...flags];
        const py = runPython(cwd, args, env);
        assert.equal(py.rc, 3, py.stdout);
        assert.ok(py.stdout.includes("inspect identity"), py.stdout);
        assert.deepEqual(readFileSync(tsLedger), before);
        const calls = gitCalls();
        const result = runReviewRoundCommand(args, { cwd, env });
        assert.equal(result.status, "defer", JSON.stringify(result));
        assert.deepEqual(gitCalls(), calls);
        assert.deepEqual(readFileSync(tsLedger), before);
      }
  });
}

for (const kind of ["cap lock", "cap append", "record lock", "memoized rows"]) {
  void test("admission recheck: " + kind, () => {
    const { cwd, base, head } = makeRepo();
    const { tsLedger, assets, env } = makeBox(
      "preferences:\n  review:\n    max_rounds: 1\n    on_cap: ask\n",
    );
    const flags = [
      "--ref",
      "topic",
      "--repo-dir",
      cwd,
      "--assets",
      assets,
      "--ledger",
      tsLedger,
      "--now",
      NOW,
    ];
    const cap = kind.startsWith("cap");
    if (cap) {
      const seed = runPython(
        cwd,
        [
          ...flags,
          "--result",
          "clean",
          "--run-id",
          "o2",
          "--base",
          base,
          "--head",
          head,
          "--evidence",
          "ev",
        ],
        env,
      );
      assert.equal(seed.rc, 0, seed.stdout);
    }
    const before = readFileSync(tsLedger);
    const args = cap ? ["--cap"] : ["--self", "--run-id", "s1"];
    const parsed = parseReviewRound(["review-round", ...flags, ...args], { cwd, home: env.HOME });
    assert.equal(parsed.status, "ok");
    const a = parsed.namespace;
    const admission = admitRound(a, cwd, env);
    const verify = admission.verify;
    let checks = 0;
    admission.verify = () => {
      if (kind !== "memoized rows" && ++checks === (kind === "cap lock" ? 1 : 2))
        appendFileSync(assets, "\n");
      return verify();
    };
    const opts = { cwd, env, admission, print: () => undefined };
    const ports = nodeRoundCapPorts(a, opts);
    if (kind === "memoized rows") {
      let reads = 0;
      const rc = runReviewRound(a, {
        ...ports,
        record: (inp, ctx) => {
          const br = nodeRecordPorts(inp, {
            ...opts,
            a,
            repoDir: cwd,
            repo: "widget",
            assets: ctx.assets,
            retry: ctx.retry,
          });
          return runNodeRecord(inp, {
            ...br,
            refRows: (names) => {
              reads++;
              return br.refRows(names);
            },
          });
        },
      });
      assert.equal(rc, 0);
      // One per pass, dry and real: each reads its own ledger snapshot.
      assert.equal(reads, 2);
    } else {
      assert.throws(() => runReviewRound(a, ports), { message: "review inputs changed" });
      assert.deepEqual(readFileSync(tsLedger), before);
    }
  });
}
