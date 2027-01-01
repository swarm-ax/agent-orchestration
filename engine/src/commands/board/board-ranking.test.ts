import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { backlogRows } from "../../backlog/host-files.ts";
import { Deferral } from "../shared/result.ts";
import { readBoardPlan } from "./board-plans.ts";
import { boardRanking, type BoardRankingInput, type BoardRankingResult } from "./board-ranking.ts";

const oracle = String.raw`
import json, sys
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, 'skills/agent-orchestration/scripts')
import orch as core

root = Path(sys.argv[1])
case = json.load(sys.stdin)
assets_path = str(root / 'assets.yaml')
assets = core._assets_at(assets_path)
options = core._board_options(assets, {})
flags = case["flags"]
a = SimpleNamespace(
    cmd="board", assets="assets input.yaml", ledger=str(root / "ledger.jsonl"),
    plans_dir="owner's plans", repo_dir="local policy", current_harness="test",
    forge_repo=flags.get("repo"), mine=flags.get("mine"), reconcile=False, now=case["now"],
    _read_only_query=True, repo=str(root),
)
records = {"roadmap": (core.read_pause_plan(str(root / "plan.md")), case["snapshot"])}
core._FULL = flags.get("full", False)
lines, notes, proposal, entries = core._sibling_module("orch_backlog_board").board_ranking(
    core, a, assets, assets_path, core.get_now(a.now), options, records,
)
if proposal is not None:
    proposal = [proposal[0], proposal[1] or None]
print(json.dumps(dict(lines=lines, notes=notes, proposal=proposal, entries=entries)))
`;

const nowText = "2026-03-04T00:00:00Z";
const now = Date.parse(nowText) * 1000;
const long = ["component", "part".repeat(40), "step".repeat(40)].join(":");
const recent = "2026-03-03T19:00:00.123456+02:00";
const old = "2026-02-20T00:00:00Z";
const closed = "2026-03-02T00:00:00Z";
const assetsText = `preferences:
  backlog: {auto_signal_threshold: 3}
  priority: {thresholds: {P2: 1}}
`;

const issues = [1, 2, 3, 4, 5, 6, 7, 8];
const plan = [
  "# Roadmap",
  "",
  "## Current state",
  "",
  "| ID | Item | State | PR / issue | Needs owner | After | Note | Threads |",
  "|---|---|---|---|---|---|---|---|",
  ...issues.map((n) => `| i${n} | Work ${n} | pending | #${n} | no | | | |`),
  "",
].join("\n");
const snapshot = { repo: "demo/widget" };

function cache() {
  const entries = issues.map(
    (n) =>
      [
        String(n),
        {
          state: "open",
          ts: n === 2 ? old : nowText,
          created_at: old,
          signatures: n === 1 ? ["fixture:linked:active"] : [],
          priority_fields: { priority: "p3", reach: n === 1 ? "skill" : "repo" },
        },
      ] as const,
  );
  const first = {
    ...Object.fromEntries(entries),
    20: { state: "closed", ts: nowText, closed_at: closed, signatures: ["z:closed:issue"] },
  };
  return JSON.stringify({
    "demo/widget": first,
    "other/project": {
      9: { state: "open", ts: nowText, priority_fields: { priority: "p3", reach: "skill" } },
    },
  });
}

function ledger(mode: "closed" | "new" | "below" = "closed") {
  const friction = (signature: string, ref: string, ts = recent, issue?: string) => ({
    event: "friction",
    repo: "widget",
    ref,
    ts,
    signature,
    ...(issue === undefined ? {} : { issue }),
  });
  return [
    { event: "usage", ts: nowText },
    friction("fixture:linked:active", "PR-1"),
    friction("fixture:linked:active", "PR-2"),
    friction(long, "PR-3"),
    friction(long, "PR-4"),
    ...(mode === "new" ? [friction(long, "PR-19")] : []),
    friction("a:equally:ranked", "PR-5"),
    friction("a:equally:ranked", "PR-6"),
    ...(mode === "closed" ? [friction("z:closed:issue", "PR-7")] : []),
    friction("z:closed:issue", "PR-8", closed),
    friction("fixture:linked:other", "PR-9", recent, "other/project#9"),
    friction("fixture:future:row", "PR-10", "2026-03-05T00:00:00Z"),
    { event: "dispatch", repo: "widget", ref: "#1", ts: nowText },
  ];
}

function parity(
  flags: NonNullable<BoardRankingInput["flags"]>,
  mode: Parameters<typeof ledger>[0] = "closed",
) {
  const root = mkdtempSync(join(tmpdir(), "board-ranking-"));
  try {
    const rows = ledger(mode);
    const forge = cache();
    writeFileSync(join(root, "assets.yaml"), assetsText);
    writeFileSync(join(root, ".forge-states.json"), forge);
    writeFileSync(join(root, "plan.md"), plan);
    const ledgerPath = join(root, "ledger.jsonl");
    writeFileSync(ledgerPath, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    const python = spawnSync("python3", ["-c", oracle, root], {
      cwd: new URL("../../../../", import.meta.url),
      encoding: "utf8",
      input: JSON.stringify({ flags, now: nowText, snapshot }),
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(python.status, 0, python.error?.message ?? python.stderr);
    const expected = JSON.parse(python.stdout) as BoardRankingResult;
    const ledgerRows = backlogRows(ledgerPath, process.env, []);
    const entries = ledgerRows.map(({ line, row }) => [line - 1, row] as const);
    const parsed = readBoardPlan(join(root, "plan.md"), "roadmap", "backlog");
    const actual = boardRanking({
      entries,
      ledgerSources: new Map(ledgerRows.map(({ line, source }) => [line - 1, source])),
      plans: new Map([["roadmap", [parsed, snapshot]]]),
      assetsText,
      forgeCache: Buffer.from(forge),
      now,
      options: { reconcile: false },
      flags: {
        ...flags,
        retry: {
          repoDir: "local policy",
          assets: "assets input.yaml",
          ledger: ledgerPath,
          plansDir: "owner's plans",
          now: nowText,
          harness: "test",
        },
      },
    });
    assert.deepEqual(actual, expected);
    assert.equal(actual.entries, entries);
    return actual;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

void test("matches Python's ordered recurring, fresh priority, mine and quiet output", () => {
  const { lines, proposal, entries } = parity({ mine: true });
  assert.deepEqual(
    lines.map((line) => line.split(":", 1)[0]),
    [
      "recurring",
      "recurring",
      "recurring",
      "note",
      "note",
      "note",
      "note",
      "backlog",
      "backlog",
      "backlog",
      "backlog",
      "quiet",
    ],
  );
  assert.ok(lines[0]?.startsWith("recurring: a:equally:ranked") === true);
  assert.ok(lines[2]?.startsWith("recurring: https://github.com/demo/widget/issues/1") === true);
  assert.ok(lines.some((line) => line.includes("…") && line.length === 350));
  assert.ok(lines.some((line) => line.includes(" +") && line.includes("'local policy'")));
  assert.ok(lines.some((line) => line.includes("last seen 2026-03-03T19:00:00.123456+02:00")));
  assert.ok(lines.at(-1)?.endsWith("(+4 more)") === true);
  assert.deepEqual(proposal, ["z:closed:issue", "https://github.com/demo/widget/issues/20"]);
  assert.equal(entries[0]?.[0], 1);
  assert.equal(entries.at(-2)?.[1].signature, "fixture:future:row");
});

void test("matches Python in full mode, with forge scope and a new filing proposal", () => {
  const { lines, proposal } = parity({ full: true, repo: "DEMO/Widget" }, "new");
  assert.ok(lines.some((line) => line.startsWith(`recurring: ${long} |`)));
  assert.ok(lines.every((line) => !line.startsWith("backlog:") && !line.includes("other/project")));
  assert.deepEqual(proposal, [long, null]);
});

void test("recurring evidence below the filing threshold leaves the proposal empty", () => {
  const { lines, proposal } = parity({}, "below");
  assert.ok(lines.some((line) => line.startsWith("recurring: a:equally:ranked")));
  assert.equal(proposal, null);
});

void test("defers both reconciliation triggers before ranking the snapshot", () => {
  const input = {
    entries: [],
    plans: new Map(),
    assetsText: "",
    now: NaN,
    options: { reconcile: false },
  };
  for (const trigger of [{ flags: { reconcile: true } }, { options: { reconcile: true } }])
    assert.throws(
      () => boardRanking({ ...input, ...trigger }),
      (err) => err instanceof Deferral && err.message === "board reconciliation needs Python",
    );
});
