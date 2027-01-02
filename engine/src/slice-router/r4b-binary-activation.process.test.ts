// R4b binary activation test suite (test-only; does NOT enable R4b in stages.ts).
// Compares Python orch.py oracle, Node CLI, and native GNU binary (AO_TEST_NATIVE_BIN)
// under AO_ENGINE=ts + AO_ALLOW_PYTHON=0 across rc, stdout/stderr, and writes (ledger, gates, receipt).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  assertMatches,
  cleanRow,
  commitFile,
  git,
  makeAutoMerge,
  makeCaseFixture,
  REF,
  TIMEOUT_MS,
  type CaseFx,
  type Engine,
  type Row,
  type Snapshot,
} from "../../tooling/process-fixtures/r4b-activation.fixture.ts";
import { testCliEntry } from "../../tooling/test-cli-entry.ts";
import { github } from "../commands/landing/node-compositor-fixture.test.ts";

const NATIVE_BIN = process.env.AO_TEST_NATIVE_BIN;
const LINEAGE_OFF_NOTE =
  "lineage: v1 r1 without cross-PR lineage (AO_NO_DAEMON=1 turns lineage off)\n";
const MERGE_CHAIN_DEFER =
  "error: merge chain\n" +
  "action: this orch land-check call is not ported to the engine; rerun with AO_ALLOW_PYTHON unset so Python answers\n";

const frozenArgs = (fx: CaseFx, base: string, head: string) => [
  "--ref",
  REF,
  "--target",
  REF,
  "--repo-dir",
  fx.repo,
  "--risk",
  "low",
  "--base",
  base,
  "--head",
  head,
  "--forge-state",
  fx.forgeState,
];
const runFrozen =
  (fx: CaseFx, base: string, head: string, rowId: string, withNow = false) =>
  (who: Engine) =>
    fx.run(who, "land-check", frozenArgs(fx, base, head), {
      seedRows: [cleanRow(REF, fx.base, fx.head, rowId)],
      withNow,
    });
const expectPass = (needle?: string) => (s: Snapshot) => {
  assert.equal(s.rc, 0, s.stdout);
  if (needle !== undefined) assert.ok(s.stdout.includes(needle), s.stdout);
  assert.ok(s.receipt !== undefined, "expected receipt to be written");
};
const expectHold = (needle?: string) => (s: Snapshot) => {
  assert.equal(s.rc, 3, s.stdout);
  if (needle !== undefined) assert.ok(s.stdout.includes(needle), s.stdout);
  assert.equal(s.receipt, undefined);
};

type Scenario = {
  readonly name: string;
  readonly policy?: string;
  readonly tsStderr?: string;
  readonly prepare: (fx: CaseFx) => (who: Engine) => Snapshot;
  readonly checkDefer?: (actual: Snapshot, expected: Snapshot, label: string) => void;
  readonly verify: (expected: Snapshot) => void;
};

const SCENARIOS: readonly Scenario[] = [
  {
    name: "github head advance (land-check holds when PR head moves past reviewed head)",
    prepare: (fx) => {
      const head2 = commitFile(fx.repo, "feat.txt", "feature change v2\n", "advance head");
      github({ ...fx, head: head2, bin: fx.bin, calls: fx.calls }, false, true);
      const args = [
        "--ref",
        REF,
        "--target",
        REF,
        "--repo",
        fx.repo,
        "--repo-name",
        "demo",
        "--risk",
        "low",
        "--base",
        fx.base,
        "--head",
        head2,
        "--adapter",
        "github",
      ];
      return (who) =>
        fx.run(who, "land-check", args, {
          seedRows: [cleanRow(REF, fx.base, fx.head, "r-init")],
          useGhStub: true,
        });
    },
    verify: expectHold(),
  },
  {
    name: "github head advance (review-round --land holds when live PR head differs)",
    tsStderr: LINEAGE_OFF_NOTE,
    prepare: (fx) => {
      fx.setForge({
        head: commitFile(fx.repo, "extra.txt", "later\n", "advance"),
        base: fx.base,
      });
      const args = [
        "--ref",
        REF,
        "--run-id",
        "r-land-adv",
        "--result",
        "clean",
        "--evidence",
        "unit:ok",
        "--base",
        fx.base,
        "--head",
        fx.head,
        "--reviewer",
        "pool-b:engine-b@high",
        "--implementer",
        "engine-a",
        "--repo-dir",
        fx.repo,
        "--land",
        "--risk",
        "low",
        "--adapter",
        fx.adapter,
        "--target",
        REF,
      ];
      return (who) => fx.run(who, "review-round", args, { withReceipt: false, withNow: true });
    },
    verify: (s) => {
      expectHold("held:")(s);
      assert.deepEqual(
        s.ledgerDelta.map((row) => (row as Row).event),
        ["review-round", "gate", "friction"],
      );
    },
  },
  {
    name: "frozen forge-state (passes matching clean review and writes receipt)",
    prepare: (fx) => (
      fx.setForge({ base: fx.base, head: fx.head }),
      runFrozen(fx, fx.base, fx.head, "r-frozen")
    ),
    verify: expectPass(),
  },
  {
    name: "frozen forge-state (holds when snapshot head differs from reviewed head)",
    prepare: (fx) => (
      fx.setForge({ base: fx.base, head: fx.base }),
      runFrozen(fx, fx.base, fx.head, "r-frozen-stale")
    ),
    verify: expectHold(),
  },
  {
    name: "frozen forge-state (holds when --now is supplied with frozen snapshot)",
    prepare: (fx) => (
      fx.setForge({ base: fx.base, head: fx.head }),
      runFrozen(fx, fx.base, fx.head, "r-frozen-now", true)
    ),
    verify: expectHold("use the adapter's live range and current time"),
  },
  {
    name: "empty commit (same-tree empty commit after clean review carries equivalence)",
    prepare: (fx) => {
      git(fx.repo, ["commit", "--allow-empty", "-qm", "same-tree"]);
      const emptyHead = git(fx.repo, ["rev-parse", "HEAD"]);
      fx.setForge({ base: fx.base, head: emptyHead });
      return runFrozen(fx, fx.base, emptyHead, "r-empty-after");
    },
    verify: expectPass("equivalent patch"),
  },
  {
    name: "empty commit (empty tree diff vs base)",
    prepare: (fx) => {
      git(fx.repo, ["checkout", "-qb", "empty-branch", fx.base]);
      git(fx.repo, ["commit", "--allow-empty", "-qm", "empty-vs-base"]);
      const emptyHead = git(fx.repo, ["rev-parse", "HEAD"]);
      fx.setForge({ base: fx.base, head: emptyHead });
      return (who) =>
        fx.run(who, "land-check", frozenArgs(fx, fx.base, emptyHead), {
          seedRows: [cleanRow(REF, fx.base, emptyHead, "r-empty-base")],
        });
    },
    verify: (s) =>
      assert.ok(s.rc === 0 || s.rc === 3, `unexpected rc=${s.rc}: ${s.stdout}${s.stderr}`),
  },
  {
    name: "automatic merge (land-check defers merge chain pre-lock with 0 writes)",
    prepare: (fx) => {
      const { base1, merged } = makeAutoMerge(fx);
      fx.setForge({ base: base1, head: merged });
      return (who) =>
        fx.run(who, "land-check", frozenArgs(fx, base1, merged), {
          seedRows: [cleanRow(REF, fx.base, fx.head, "r-pre-merge")],
        });
    },
    checkDefer: (actual, expected, label) => {
      assert.equal(actual.pyStubCalled, false, `${label}: must not invoke Python`);
      assert.deepEqual(
        [actual.rc, actual.stdout, actual.stderr],
        [1, "", MERGE_CHAIN_DEFER],
        label,
      );
      assert.deepEqual(
        [actual.ledgerDelta, actual.gates, actual.receipt],
        [[], undefined, undefined],
        label,
      );
      assert.ok(expected.stdout.includes("advisory: chained merge"), expected.stdout);
    },
    verify: expectPass("advisory: chained merge"),
  },
  {
    name: "automatic merge (review-round --merge-from records clean automatic merge)",
    prepare: (fx) => {
      const { base1, merged } = makeAutoMerge(fx);
      const impl = (base: string, head: string): Row => ({
        event: "implementation",
        repo: "demo",
        ref: REF,
        role: "implementer",
        provider: "pool-a",
        model: "engine-a",
        effort: "high",
        family: "fam-a",
        base,
        head,
        ts: "2026-12-25T09:00:00+00:00",
      });
      const baseImpl = impl(fx.base, fx.head);
      const pre = fx.run(
        "python",
        "review-round",
        [
          "--ref",
          REF,
          "--run-id",
          "r-pre-merge",
          "--result",
          "clean",
          "--evidence",
          "unit:ok",
          "--base",
          fx.base,
          "--head",
          fx.head,
          "--reviewer",
          "pool-b:engine-b@high",
          "--implementer",
          "engine-a",
          "--repo-dir",
          fx.repo,
        ],
        { seedRows: [baseImpl], withReceipt: false, withNow: true },
      );
      assert.equal(pre.rc, 0, pre.stdout + pre.stderr);
      const preRow = pre.ledgerDelta.find(
        (r): r is Row => typeof r === "object" && r !== null && (r as Row).event === "review-round",
      );
      assert.ok(preRow !== undefined, "expected seeded review-round row");
      const args = [
        "--ref",
        REF,
        "--run-id",
        "r-merge-from",
        "--result",
        "clean",
        "--evidence",
        "merge:clean",
        "--base",
        base1,
        "--head",
        merged,
        "--merge-from",
        `${fx.base}..${fx.head}`,
        "--reviewer",
        "pool-b:engine-b@high",
        "--implementer",
        "engine-a",
        "--repo-dir",
        fx.repo,
      ];
      return (who) =>
        fx.run(who, "review-round", args, {
          seedRows: [baseImpl, impl(base1, merged), preRow],
          withReceipt: false,
          withNow: true,
        });
    },
    verify: (s) => {
      assert.equal(s.rc, 0, s.stdout + s.stderr);
      assert.equal(s.ledgerDelta.length, 1);
    },
  },
  {
    name: "text-only inheritance (delta inside text_only_paths carries clean review)",
    policy: '- Review-options: {"text_only_paths":["docs/"]}\n',
    prepare: (fx) => {
      const head2 = commitFile(fx.repo, "docs/notes.md", "notes\n", "docs only");
      fx.setForge({ base: fx.base, head: head2 });
      return runFrozen(fx, fx.base, head2, "r-text-only");
    },
    verify: expectPass("text-only delta"),
  },
  {
    name: "text-only inheritance (delta outside text_only_paths holds)",
    policy: '- Review-options: {"text_only_paths":["docs/"]}\n',
    prepare: (fx) => {
      const head2 = commitFile(fx.repo, "feat.txt", "changed code\n", "non-doc edit");
      fx.setForge({ base: fx.base, head: head2 });
      return runFrozen(fx, fx.base, head2, "r-non-doc");
    },
    verify: expectHold("outside the text-only allowance"),
  },
];

for (const scenario of SCENARIOS) {
  const runFor = (engine: "node" | "native") => (t: TestContext) => {
    // capability: AO_TEST_NATIVE_BIN is unset
    if (engine === "native" && NATIVE_BIN === undefined)
      return t.skip("AO_TEST_NATIVE_BIN is unset");
    const fx = makeCaseFixture(t, scenario.policy);
    const exec = scenario.prepare(fx);
    const expected = exec("python");
    const actual = exec(engine);
    const label = `${scenario.name} (${engine} vs python)`;
    if (scenario.checkDefer !== undefined) scenario.checkDefer(actual, expected, label);
    else assertMatches(actual, expected, label, scenario.tsStderr);
    scenario.verify(expected);
  };
  void test(`R4b node vs python: ${scenario.name}`, runFor("node"));
  void test(`native-safe: R4b native vs python: ${scenario.name}`, runFor("native"));
}

void test("R4b hybrid gate: land-check defers cleanly while stage is not approved", (t) => {
  const fx = makeCaseFixture(t);
  const [ledger, home, state] = [
    join(fx.work, "hybrid-ledger.jsonl"),
    join(fx.work, "hybrid-home"),
    join(fx.work, "hybrid-state"),
  ];
  mkdirSync(home, { recursive: true });
  mkdirSync(state, { recursive: true });
  writeFileSync(ledger, JSON.stringify(cleanRow(REF, fx.base, fx.head, "r-hyb")) + "\n");
  const res = spawnSync(
    process.execPath,
    [
      testCliEntry(),
      "land-check",
      ...frozenArgs(fx, fx.base, fx.head),
      "--ledger",
      ledger,
      "--assets",
      fx.assets,
    ],
    {
      cwd: fx.repo,
      encoding: "utf8",
      input: "",
      timeout: TIMEOUT_MS,
      env: {
        ...fx.env,
        HOME: home,
        XDG_STATE_HOME: state,
        AO_ENGINE: "hybrid",
        AO_ENGINE_SHADOW: "0",
        PATH: fx.stubPath,
      },
    },
  );
  assert.ifError(res.error);
  assert.equal(res.status, 99, res.stdout + res.stderr);
  assert.equal(existsSync(fx.pyStubLog), true, "hybrid must defer unapproved R4b land-check");
  assert.ok(readFileSync(fx.pyStubLog, "utf8").includes("land-check"));
});
