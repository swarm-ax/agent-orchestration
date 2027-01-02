import assert from "node:assert/strict";
import test from "node:test";

import { bwrapWorks } from "./box.ts";
import { runCases, type TwinCase } from "./case-runner.ts";
import { exactReply, type Pair } from "./case-snapshot.ts";
import { dispatch, floorPattern, repair, shortRefCase } from "./rows/select-short-ref.ts";

const CONFIG = "home/.config/agent-orchestration";

void test("the short-ref declaration leaves ordinary disagreements visible", () => {
  if (!bwrapWorks()) return;
  const { results } = runCases(shortRefControls, "HEAD");
  assert.deepEqual(
    results.map(({ name, phases }) => [
      name,
      phases.map(({ failure, difference }) => failure ?? difference),
    ]),
    [
      ["unverified reviewer ref", ["D-3391-short-ref", "D-3391-short-ref"]],
      ["verified repair", ["ledger bytes differ", "ledger bytes differ"]],
      ["Python records a quota follow-up", ["exit 3, Python exit 4", "exit 3, Python exit 4"]],
      [
        "parse error",
        [
          "candidate deferred (invalid arguments for orch select)",
          "candidate deferred (invalid arguments for orch select)",
        ],
      ],
      ["unrelated earlier hold", ["stdout differs", "stdout differs"]],
    ],
  );
});

function checkRepair(python: Pair, candidate: Pair): void {
  const floor = floorPattern("github.com-example-fixture#7", {
    version: 1,
    authority: "github.com",
    repo_path: "example/fixture",
    kind: "pr",
    item_id: "7",
    proof: { fetch: "github.com/example/fixture" },
  });
  for (const [side, runs] of [
    ["Python", python],
    ["TypeScript", candidate],
  ] as const) {
    for (const [index, run] of runs.entries()) {
      const want = { ...dispatch, ledger: new RegExp(floor.repeat(index + 1), "u") };
      assert.equal(exactReply(want, run), undefined, `${side} repair call ${index + 1}`);
    }
  }
}

const { argv: shortArgv } = shortRefCase;
const quotaArgs = new Map([
  ["low", "high"],
  ["claude:claude-opus-5-5,codex:gpt-6-2-sol", "codex:gpt-6-2-sol"],
]);
const shortRefControls = [
  shortRefCase,
  {
    ...shortRefCase,
    name: "verified repair",
    argv: repair,
    expected: "answer",
    inspect: checkRepair,
  },
  {
    ...shortRefCase,
    name: "Python records a quota follow-up",
    argv: shortArgv.map((arg) => quotaArgs.get(arg) ?? arg),
    files: {
      ...shortRefCase.files,
      [`${CONFIG}/assets.yaml`]: [
        "version: 1",
        "providers:",
        "  - {id: claude, status: ok}",
        "  - {id: codex, status: exhausted, exhausted_until: 2026-01-01T03:00:00+00:00}",
        "",
      ].join("\n"),
    },
    expected: "answer",
  },
  {
    ...shortRefCase,
    name: "parse error",
    argv: [...shortArgv, "--not-a-real-option"],
    expected: "answer",
  },
  {
    ...shortRefCase,
    name: "unrelated earlier hold",
    argv: [...shortArgv, "--final-review"],
    expected: "answer",
  },
] satisfies TwinCase[];
