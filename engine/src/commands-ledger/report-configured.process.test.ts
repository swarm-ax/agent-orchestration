import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runLedgerMutation } from "../commands/ledger/entry.ts";
import {
  c,
  checkCli,
  d,
  orch,
  runCases,
  rx,
  skillVersion,
  type Box,
} from "../commands/ledger/harness.process.test.ts";
import { pythonRegex } from "../parity/regex.ts";

const IDEM_KEY = pythonRegex(String.raw`^[0-9a-f]{32}\Z`);
const recorded = '{"event":"report","repo":"orchard","ref":"ev-1"}\n';
const configured = {
  home: {
    "assets.yaml": "preferences: {owner_language: es, report_acks: true}\n",
    "ledger.jsonl": recorded,
    "ledger.jsonl.reports.lock": "",
  },
  work: { ".agents/orchestration.md": "# Orchestration policy\n\n- Repo-name: orchard\n" },
  env: (box: Box) => ({
    AO_HOST_ID: "fixture-host",
    XDG_CONFIG_HOME: join(box.home, "config"),
    XDG_STATE_HOME: join(box.home, "state"),
  }),
};

const report = (event: string, kind: string, ...extra: string[]): string[] => [
  "report",
  "--event",
  event,
  "--kind",
  kind,
  ...extra,
];

const archived = c(
  "a configured update suppresses a recorded event in an archive",
  [report("ev-1", "update")],
  {
    ...configured,
    home: {
      ...configured.home,
      "ledger.jsonl": "",
      "ledger.jsonl.archive-0000000000000001": recorded,
    },
  },
);

const named = c(
  "a configured ack finds its recorded event in a named ledger via a repo alias",
  [report("ev-1", "ack", "--ledger", "alternate.jsonl")],
  {
    ...configured,
    home: {
      ...configured.home,
      "assets.yaml": "preferences: {ledger: {repo_aliases: {orchard-old: orchard}}}\n",
      "ledger.jsonl": "",
    },
    work: {
      ".agents/orchestration.md": "# Orchestration policy\n\n- Repo-name: orchard-old\n",
      "alternate.jsonl": recorded,
      "alternate.jsonl.reports.lock": "",
    },
  },
);

const missingLock = c(
  "a configured duplicate creates a missing report lock like Python",
  [report("ev-1", "update")],
  {
    ...configured,
    home: { "assets.yaml": configured.home["assets.yaml"], "ledger.jsonl": recorded },
  },
);

const prefix = "a".repeat(64);
const thread = `mcp:launch:${prefix}`;
const update = (event: string): string[] =>
  report(event, "update", "--now", "2026-01-02T00:00:00Z");
const events = [update(prefix + "b".repeat(16)), update(prefix + "c".repeat(16)), update(thread)];

await runCases([
  archived,
  named,
  missingLock,
  // Each full local ID gets one row, even when two share a prefix. Repeats only read.
  c("preserves and deduplicates full local event IDs", [...events, ...events], {
    ...configured,
    has: rx`"local_id":"mcp:launch:a{64}"`,
  }),
  d(
    "forge-like IDs and paths defer before creating a report lock or writing a row",
    [update("pr-12"), update("https:-github.com-o-r-pull-12"), update("C:/tmp/event")],
    { ...configured, home: { "assets.yaml": configured.home["assets.yaml"] } },
  ),
  c(
    "a configured duplicate answers when an orphan rollup file has no index",
    [report("ev-1", "ack")],
    {
      ...configured,
      home: { ...configured.home, "ledger.jsonl.rollup-0000000000000001": "" },
    },
  ),
  d("a configured duplicate defers if its ledger has a torn row", [report("ev-1", "ack")], {
    ...configured,
    home: { ...configured.home, "ledger.jsonl": '{"event":\n' + recorded },
  }),
]);

for (const spec of [archived, named, missingLock]) await checkCli(spec);
await checkCli(c("reports a complete thread ID", [update(thread)], configured));

function normalizeRow(row: Record<string, unknown>): Record<string, unknown> {
  const { ts: _ts, idempotency_key: _key, ...rest } = row;
  assert.equal(typeof row.ts, "string");
  assert.match(String(row.idempotency_key), IDEM_KEY);
  return rest;
}

function makeConfiguredBox() {
  const base = mkdtempSync(join(tmpdir(), "report-cfg-"));
  const home = join(base, "home");
  const work = join(base, "work");
  mkdirSync(join(work, ".agents"), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "assets.yaml"), configured.home["assets.yaml"]);
  writeFileSync(join(home, "ledger.jsonl"), recorded);
  writeFileSync(join(home, "ledger.jsonl.reports.lock"), "");
  writeFileSync(
    join(work, ".agents/orchestration.md"),
    configured.work[".agents/orchestration.md"],
  );
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
    AO_HOST_ID: "0123456789abcdef0123456789abcdef",
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_STATE_HOME: join(home, "state"),
    ...(process.env.TZ !== undefined ? { TZ: process.env.TZ } : {}),
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  return { base, home, work, env, ledger: join(home, "ledger.jsonl") };
}

for (const [label, args] of [
  ["a configured report with a new ack event appends under withLedgerLock", report("ev-2", "ack")],
  [
    "a configured update formats owner_language and board --mine hint like Python",
    report("ev-3", "update"),
  ],
] as const) {
  await test(label, () => {
    const tsBox = makeConfiguredBox();
    const pyBox = makeConfiguredBox();
    try {
      const actual = runLedgerMutation("report", args.slice(1), {
        cwd: tsBox.work,
        assetsPath: tsBox.env.AGENT_ORCHESTRATION_ASSETS ?? "",
        env: tsBox.env,
        skillVersion,
      });
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.ok(existsSync(`${tsBox.ledger}.write.lock.sqlite`), "uses .write.lock.sqlite");
      const expected = spawnSync(orch.file, [...orch.lead, ...args], {
        cwd: pyBox.work,
        env: pyBox.env,
        encoding: "utf8",
      });
      assert.deepEqual(
        [actual.exitCode, actual.stdout, actual.stderr],
        [expected.status, expected.stdout, expected.stderr],
      );
      const tsRow = JSON.parse(
        readFileSync(tsBox.ledger, "utf8").trimEnd().split("\n").at(-1) ?? "{}",
      ) as Record<string, unknown>;
      const pyRow = JSON.parse(
        readFileSync(pyBox.ledger, "utf8").trimEnd().split("\n").at(-1) ?? "{}",
      ) as Record<string, unknown>;
      assert.deepEqual(normalizeRow(tsRow), normalizeRow(pyRow));
    } finally {
      rmSync(tsBox.base, { recursive: true, force: true });
      rmSync(pyBox.base, { recursive: true, force: true });
    }
  });
}
