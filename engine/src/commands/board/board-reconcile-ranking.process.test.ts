import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  ALPHA,
  assertCleanDefer,
  assertParity,
  forge,
  NOW,
  openStates,
  plan,
  PREFERENCE,
  row,
  runPair,
} from "../../../tooling/parity/board-reconcile-fixture.ts";

const SKILL_VERSION =
  readFileSync(new URL("../../../../skills/agent-orchestration/SKILL.md", import.meta.url), "utf8")
    .split("\n")
    .find((line) => line.startsWith('  version: "'))
    ?.split('"')[1] ?? "";

const ledgerRows = (...events: object[]): string =>
  events
    .map(
      (event) =>
        JSON.stringify({
          repo: "acme/widgets",
          ts: "2026-03-19T11:00:00+00:00",
          ...event,
        }) + "\n",
    )
    .join("");

void test("reconciliation ranks recurring ledger evidence against the staged forge observations", () => {
  const fixture = {
    plans: {
      "a.md": plan("acme/widgets", [row("a1", "pending", "#1")], "- Owner thread: t-1"),
      "b.md": plan("other/widgets", [row("b1", "pending", "#2")], "- Owner thread: t-2"),
    },
    ledger: ledgerRows(
      { event: "friction", ref: "#1", category: "runtime", thread: "t-1", run_id: "a" },
      { event: "failure", ref: "#1", thread: "t-1", run_id: "b" },
      { event: "complete", outcome: "failed", ref: "#1", thread: "t-1", run_id: "c" },
      { event: "filing", ref: "work", rows: [1] },
      { event: "retro-upstream", ref: "work" },
    ),
    gh: forge(openStates("2026-03-01T00:00:00Z")),
  };
  for (const [args, assets] of [
    [["--reconcile"], "version: 1\n"],
    [["--mine", "t-1"], PREFERENCE],
    [["--full", "--mine", "t-1"], PREFERENCE],
    [["--ack-version", SKILL_VERSION, "--mine", "t-1"], PREFERENCE],
    [["--json", "--publish", "out.json"], PREFERENCE],
  ] as const) {
    const out = assertParity([...args, "--now", NOW], { ...fixture, assets }, args.join(" "));
    if (!args.some((arg) => arg === "--json")) {
      assert.ok(out.includes("recurring: https://github.com/acme/widgets/issues/1 | 3 occurrence"));
      assert.ok(!out.includes("quiet: acme/widgets#1"));
    }
  }
});

void test("unmodelled ledger ranking defers before any reconcile, owner, nudge or publish write", () => {
  const plans = {
    "a.md": plan("acme/widgets", [row("a1", "pending", "#1")], "- Owner thread: t-1"),
  };
  const gh = forge(openStates("2026-03-01T00:00:00Z"));
  const cache =
    '{"acme/widgets":{"1":{"state":"open","ts":"2026-03-19T11:00:00Z","created_at":"2026-03-01T00:00:00Z"}}}';
  const cases = [
    [
      ledgerRows({ event: "failure", ref: "#1", ts: "20260319T110000Z" }),
      "timestamp outside the supported ISO form",
    ],
    [
      ledgerRows({ event: "filing", ref: "work", rows: [1] }).replace("[1]", "[1.0]"),
      "decimal JSON spelling in integer-sensitive evidence row",
    ],
    [
      ledgerRows({ event: "retro-upstream", ref: "work", extra: "unsafe" }).replace(
        '"unsafe"',
        "9007199254740992",
      ),
      "JSON integer outside the safe range",
    ],
  ] as const;
  for (const [ledger, reason] of cases)
    for (const [args, assets] of [
      [["--reconcile", "--publish", "out.json"], "version: 1\n"],
      [["--nudge", "--mine", "t-1"], PREFERENCE],
    ] as const) {
      const res = runPair([...args, "--now", NOW], { assets, ledger, cache, plans, gh });
      assert.deepEqual(res.tsRes, { status: "defer", reason });
      assert.equal(res.pyRes.status, 0, res.pyRes.stderr);
    }
});

void test("quiet follows the ranking: offsets Python reads, no pull request URLs", () => {
  const offset = assertParity(
    ["--reconcile", "--now", NOW],
    { assets: "version: 1\n", plans: ALPHA, gh: forge(openStates("2026-03-01T00:00:00+0000")) },
    "+0000 offset",
  );
  assert.ok(offset.includes("quiet: acme/widgets#1"));
  const pull = assertParity(
    ["--reconcile", "--now", NOW],
    {
      assets: "version: 1\n",
      plans: {
        "a.md": plan("acme/widgets", [
          row("a1", "pending", "https://github.com/acme/widgets/pull/1"),
        ]),
      },
      gh: forge(openStates("2026-03-01T00:00:00Z")),
    },
    "pull URL",
  );
  assert.ok(!pull.includes("quiet:"));
});

void test("friction naming nothing does not turn a reconciliation into a ranking", () => {
  const ledger = '{"ts":"2026-03-19T00:00:00+00:00","event":"friction","kind":"x"}\n';
  for (const [name, plans] of [
    ["with plans", ALPHA],
    ["without plans", undefined],
  ] as const)
    assertParity(
      ["--reconcile", "--now", NOW],
      {
        assets: "version: 1\n",
        ledger,
        ...(plans === undefined ? {} : { plans }),
        gh: forge(openStates("2026-03-01T00:00:00Z")),
      },
      name,
    );
});

void test("unmodelled reconcile preferences and ranking inputs defer without filesystem changes", () => {
  for (const value of ['"true"', "1", "[true]", "{enabled: true}"]) {
    const res = runPair(["--nudge", "--now", NOW], {
      assets: PREFERENCE.replace("true", value),
      plans: ALPHA,
    });
    assert.deepEqual(res.tsRes, { status: "defer", reason: "board.reconcile needs Python" });
  }
  assertCleanDefer(
    ["--json", "--now", NOW],
    {
      assets: PREFERENCE,
      cache:
        '{"acme/widgets":{"1":{"state":"open","ts":"2026-03-20T11:55:00Z","created_at":"20260301T000000Z"}}}',
      plans: ALPHA,
    },
    "unmodelled ranking date after forge-state preparation",
  );
  assertCleanDefer(
    ["--now", NOW],
    {
      assets: PREFERENCE,
      plans: ALPHA,
      ledger:
        JSON.stringify({ event: "friction", ts: "20260320T120000Z", issue: "acme/widgets#1" }) +
        "\n",
    },
    "ledger issue timestamp outside supported ISO form",
  );
});
