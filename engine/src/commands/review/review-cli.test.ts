// The review-round command checks before the ledger (B4f3, cases B7.1-B7.3 and B7.5): the report
// contract, `review_result` and its repeat command, and `_review_round`'s holds in Python's order.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { preLedger, repeatReportImport, reviewReportContract, reviewResult } from "./entry.ts";
import type { PreLedger, PreLedgerHooks } from "./entry.ts";
import { Defer, expandUser } from "./report-text.ts";

const URL = "https://github.com/o/r/pull/7";
// `review-round --ref URL --run-id r1` as argparse sets it.
const ARGS: Readonly<Record<string, unknown>> = {
  ...Object.fromEntries(
    (
      "adapter adjudicate assets attestation available base catalog current_harness delta_from " +
      "forge_state from_report head implementer ledger merge_from merge_method now rebase_from " +
      "repo repo_dir report result reviewer risk selection target"
    )
      .split(" ")
      .map((name) => [name, null]),
  ),
  ...Object.fromEntries(
    "brief cap close_and_redesign dirty full land self_review text_only wait_checks"
      .split(" ")
      .map((name) => [name, false]),
  ),
  cmd: "review-round",
  evidence: [],
  finding_class: [],
  resolves: [],
  ref: URL,
  run_id: "r1",
};
const args = (changes: Record<string, unknown> = {}) => ({ ...ARGS, ...changes });

void test("the report contract names every verdict and class (review_report_contract)", () => {
  assert.deepEqual(reviewReportContract(), [
    "REVIEWER ONLY: Start the report with these headers, using one verdict and actual counts.",
    "VERDICT: clean|findings|regression|design-gap (use findings + regression-vs-base on round 1 or vs base; regression only after a prior fix)",
    "FINDINGS: CLASS=COUNT ... (required for findings; clean permits positive counts only for follow-up or accepted-risk); when VERDICT is not clean, also include a separate line starting with ITEMS: <id>:<class>:<real|ci|contrived> ... (e.g. ITEMS: F1:security:real F2:accepted-risk:contrived)",
    "Finding classes: regression-vs-base, security, data-loss, follow-up, accepted-risk, false-pass, hang, ci-fail, other",
  ]);
});

void test("the repeat command keeps the forge URL, the evidence and the identity (B7.5)", () => {
  const a = args({
    current_harness: "codex",
    reviewer: "p:m@high",
    from_report: "~/rep ort.md",
    evidence: ["ci", "a b"],
    dirty: true,
    repo: "o/r",
    now: "2026-12-22T00:00:00Z",
  });
  assert.equal(
    repeatReportImport(a),
    `orch.py --harness codex review-round --ref ${URL} --from-report '~/rep ort.md' --evidence ci --evidence 'a b' --dirty --run-id r1 --reviewer p:m@high --repo o/r --now 2026-12-22T00:00:00Z`,
  );
  const selected = args({ ref: "PR-1", selection: "sel", from_report: "x.md" });
  assert.equal(
    repeatReportImport(selected),
    "orch.py review-round --ref PR-1 --from-report x.md --selection sel",
  );
  assert.throws(() => repeatReportImport(args({ from_report: "x", evidence: "ci" })), TypeError);
});

void test("review_result reads flags or a report, and repeats a blocking import", () => {
  const dir = mkdtempSync(join(tmpdir(), "b4f3-"));
  try {
    writeFileSync(join(dir, "blocking.md"), "VERDICT: clean\nFINDINGS: security=1\n");
    writeFileSync(join(dir, "bad.md"), "VERDICT: maybe\n");
    writeFileSync(join(dir, "clean.md"), "VERDICT: clean\nFINDINGS: follow-up=1\n");
    const example = [
      "VERDICT: findings",
      "FINDINGS: regression-vs-base=1 security=0 data-loss=0 follow-up=0 accepted-risk=0 false-pass=0 hang=0 ci-fail=0 other=0",
    ];
    const blocking = join(dir, "blocking.md");
    assert.deepEqual(reviewResult(args({ from_report: blocking, resolves: ["r0"] }), dir), {
      kind: "invalid",
      message: `hold review recording: VERDICT: clean conflicts with blocking FINDINGS: security=1; correct the report to VERDICT: findings; omit --resolves while blocking findings remain; then run orch.py review-round --ref ${URL} --from-report ${blocking} --run-id r1`,
      example,
      advisories: [],
    });
    assert.deepEqual(reviewResult(args({ from_report: join(dir, "bad.md") }), dir), {
      kind: "invalid",
      message: "use VERDICT: clean|findings|regression|design-gap in --from-report",
      example,
      advisories: [],
    });
    assert.deepEqual(reviewResult(args({ from_report: "~/clean.md" }), dir), {
      kind: "result",
      result: "clean",
      counts: { "follow-up": 1 },
      unexecuted: [],
      items: [],
      advisories: [],
    });
    const conflict = {
      kind: "invalid",
      message: "use --from-report or --result and --finding-class",
    };
    assert.deepEqual(reviewResult(args({ from_report: blocking, result: "clean" }), dir), {
      ...conflict,
      advisories: [],
    });
    assert.deepEqual(reviewResult(args({ from_report: blocking, finding_class: ["hang"] }), dir), {
      ...conflict,
      advisories: [],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(
    reviewResult(args({ result: "findings", finding_class: ["security=2"] }), undefined),
    {
      kind: "result",
      result: "findings",
      counts: { security: 2 },
      unexecuted: [],
      items: [],
      advisories: [],
    },
  );
  assert.equal(reviewResult(args(), undefined).kind, "result");
  assert.deepEqual(reviewResult(args({ finding_class: ["nope"] }), undefined), {
    kind: "invalid",
    message:
      "pass --finding-class CLASS or CLASS=COUNT (regression-vs-base, security, data-loss, follow-up, accepted-risk, false-pass, hang, ci-fail, other)",
    advisories: [],
  });
});

interface Seen {
  readonly calls: unknown[][];
  readonly hooks: PreLedgerHooks;
}

/** Hooks that answer from `state` and record each call. */
function seen(state: Readonly<Record<string, unknown>> = {}): Seen {
  const calls: unknown[][] = [];
  const answer = (name: string, value: unknown, ...rest: unknown[]) => {
    calls.push([name, ...rest]);
    return value;
  };
  return {
    calls,
    hooks: {
      readAssets: () => {
        answer("readAssets", undefined);
        if (state.assets === "raise") throw new Error("assets");
      },
      home: "/home/h/",
      isDir: (path) => answer("isDir", path !== "/home/h/missing", path) as boolean,
      defaultRepoDir: () => answer("defaultRepoDir", "/default") as string,
      skillHold: (repoDir) => answer("skillHold", state.skill, repoDir) as string | undefined,
      logRepo: (repoDir) =>
        answer("logRepo", "repo" in state ? state.repo : "o/r", repoDir) as string | undefined,
      admissionHold: (repo) => answer("admission", state.admission, repo) as string | undefined,
    },
  };
}

const action = (rc: number, text: string): PreLedger => ({
  kind: "exit",
  rc,
  lines: ["action: " + text],
});

void test("--land needs an independent round and an adapter (validate_land_args)", () => {
  const { calls, hooks } = seen();
  for (const name of ["self_review", "brief", "text_only", "cap", "close_and_redesign"])
    assert.deepEqual(
      preLedger(args({ land: true, [name]: true }), hooks),
      action(
        1,
        "--land requires an independent review round; remove --land or record the review round first",
      ),
    );
  assert.deepEqual(preLedger(args({ land: true, adapter: "" }), hooks), {
    kind: "exit",
    rc: 3,
    lines: [
      "held:adapter-required: --land requires --adapter ADAPTER; action: rerun the original review-round command with --adapter ADAPTER (or omit --land to record only)",
    ],
  });
  assert.equal(preLedger(args({ land: 1, adapter: null }), hooks).kind, "round");
  assert.equal(preLedger(args({ land: true, adapter: "./a" }), hooks).kind, "round");
  assert.equal(calls[0]?.[0], "readAssets");
});

void test("the PR text review defers; a committed delta goes on", () => {
  const { hooks } = seen();
  assert.throws(() => preLedger(args({ text_only: true }), hooks), Defer);
  // Python enters `_pr_text_review` before the self-review rules (#1625 r1 F1).
  const self = { self_review: true, resolves: ["r"], ref: "PR-12" };
  assert.throws(() => preLedger(args({ text_only: true, ...self }), hooks), Defer);
  assert.equal(
    preLedger(args({ text_only: true, delta_from: "c".repeat(40) }), hooks).kind,
    "round",
  );
});

void test("a self-review pass records no resolutions, report or review evidence", () => {
  const { hooks } = seen();
  const self = (changes: Record<string, unknown>) =>
    preLedger(args({ self_review: true, ...changes }), hooks);
  assert.deepEqual(
    self({ resolves: ["r0"] }),
    action(
      1,
      `implementer pass r1 cannot record --resolves; record the pass with orch.py review-round --ref ${URL} --self --run-id r1 and request an independent review`,
    ),
  );
  assert.deepEqual(
    self({ resolves: ["r0"], run_id: "bad id", repo: "o/r", assets: "a.yaml" }),
    action(
      1,
      `implementer pass (missing ID) cannot record --resolves; record the pass with orch.py review-round --ref ${URL} --self --repo o/r --assets a.yaml --run-id "$SELF_RUN_ID" and request an independent review`,
    ),
  );
  assert.deepEqual(self({ resolves: ["r0"], from_report: "x.md" }), self({ resolves: ["r0"] }));
  assert.deepEqual(
    self({ from_report: "x.md" }),
    action(1, "use --from-report for an independent review round; record --self with a pass ID"),
  );
  const fields = [
    { adjudicate: [""] },
    { result: "clean" },
    { evidence: ["ci"] },
    { rebase_from: "" },
    { merge_from: "" },
    { forge_state: "s.json" },
    { base: "a".repeat(40) },
    { delta_from: "c".repeat(40) },
  ];
  for (const changes of fields)
    assert.deepEqual(
      self(changes),
      action(
        1,
        "record --self with a pass ID or record the independent review with its result and evidence",
      ),
      JSON.stringify(changes),
    );
  assert.equal(self({ rebase_from: null, forge_state: "", adjudicate: [] }).kind, "round");
});

void test("a recorded round needs a pass or run ID, unless it only inspects", () => {
  const { hooks } = seen();
  const missing = action(1, "pass --run-id from the independent reviewer run");
  assert.deepEqual(preLedger(args({ run_id: null }), hooks), missing);
  assert.deepEqual(preLedger(args({ run_id: "bad id" }), hooks), missing);
  assert.deepEqual(
    preLedger(args({ run_id: "", self_review: true }), hooks),
    action(1, "pass --run-id from the self-review pass"),
  );
  for (const name of ["brief", "cap", "close_and_redesign"])
    assert.equal(preLedger(args({ run_id: null, [name]: true }), hooks).kind, "round", name);
});

void test("the Repo-name and checkout checks come after the assets are read", () => {
  const { calls, hooks } = seen();
  assert.deepEqual(
    preLedger(args({ repo: " .. " }), hooks),
    action(1, "pass a canonical name with --repo-name and a checkout with --repo-dir"),
  );
  assert.deepEqual(calls, [["readAssets"]]);
  assert.equal(preLedger(args({ repo: " o-r\t" }), seen().hooks).kind, "round");
  assert.deepEqual(
    preLedger(args({ repo: "ő/r" }), seen().hooks),
    action(1, "pass a canonical name with --repo-name and a checkout with --repo-dir"),
  );
  assert.equal(preLedger(args({ repo: "équipe.一-²" }), seen().hooks).kind, "round");
  assert.throws(() => preLedger(args({ repo: ".." }), seen({ assets: "raise" }).hooks), {
    message: "assets",
  });
  assert.deepEqual(
    preLedger(args({ repo_dir: "~/missing" }), hooks),
    action(1, "pass a readable repository directory with --repo-dir"),
  );
  assert.deepEqual(calls.at(-1), ["isDir", "/home/h/missing"]);
  assert.throws(() => preLedger(args({ repo_dir: "~other/x" }), hooks), Defer);
});

void test("the skill, repository and admission holds, then the round (B7.1, B7.2)", () => {
  const round = seen();
  assert.deepEqual(preLedger(args({ repo_dir: "~/w" }), round.hooks), {
    kind: "round",
    repo: "o/r",
    repoDir: "/home/h/w",
  });
  assert.deepEqual(round.calls, [
    ["readAssets"],
    ["isDir", "/home/h/w"],
    ["skillHold", "/home/h/w"],
    ["logRepo", "/home/h/w"],
    ["admission", "o/r"],
  ]);
  const skill = seen({ skill: "skill 1.2 needs 1.3" });
  assert.deepEqual(
    preLedger(args(), skill.hooks),
    action(3, "hold review-round; skill 1.2 needs 1.3"),
  );
  assert.deepEqual(skill.calls.at(-1), ["skillHold", "/default"]);
  assert.equal(preLedger(args(), seen({ skill: "" }).hooks).kind, "round");
  const unnamed = action(1, "pass --repo-name with the canonical repository name");
  assert.deepEqual(preLedger(args(), seen({ repo: undefined }).hooks), unnamed);
  assert.deepEqual(preLedger(args(), seen({ repo: "" }).hooks), unnamed);
  assert.deepEqual(
    preLedger(args(), seen({ admission: "held: identity; run orch.py x" }).hooks),
    action(3, "held: identity; run orch.py x"),
  );
  assert.equal(preLedger(args(), seen({ admission: "" }).hooks).kind, "round");
});

void test("expanduser strips HOME's trailing slashes and falls back to the root", () => {
  assert.equal(expandUser("~/x", "/h/"), "/h/x");
  assert.equal(expandUser("~", "/h//"), "/h");
  assert.equal(expandUser("~/x", "/"), "/x");
  assert.equal(expandUser("~", "/"), "/");
  assert.equal(expandUser("~", ""), "/");
  assert.equal(expandUser("x/~", "/h"), "x/~");
  assert.throws(() => expandUser("~", undefined), Defer);
});
