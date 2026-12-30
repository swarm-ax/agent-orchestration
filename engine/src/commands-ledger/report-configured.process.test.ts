import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runLedgerMutation } from "../commands/ledger/entry.ts";
import {
  c,
  checkCli,
  orch,
  runCases,
  skillVersion,
  type Box,
} from "../commands/ledger/harness.process.test.ts";
import { pythonRegex } from "../parity/regex.ts";
import { assertNativeRefusal } from "./report-refusal-harness.test.ts";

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

await runCases([
  archived,
  named,
  missingLock,
  c(
    "a report uses the supplied conversation language when policy is silent",
    [report("ev-2", "ack", "--conversation-language", "es")],
    {
      ...configured,
      home: { ...configured.home, "assets.yaml": "preferences: {report_acks: true}\n" },
    },
  ),
  c(
    "a configured duplicate answers when an orphan rollup file has no index",
    [report("ev-1", "ack")],
    {
      ...configured,
      home: { ...configured.home, "ledger.jsonl.rollup-0000000000000001": "" },
    },
  ),
]);

for (const spec of [archived, named, missingLock]) await checkCli(spec);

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

await test("ledger commands refuse unsafe inputs without Python or filesystem writes", () => {
  const box = makeConfiguredBox();
  try {
    const broken = Buffer.from([0xff, 0xfe, 0x0a]);
    writeFileSync(box.ledger, broken);
    writeFileSync(join(box.work, "bad.jsonl"), Buffer.from([0xff, 0xfe, 0x0a]));
    const env = { ...box.env, AO_ALLOW_PYTHON: "0" };
    const inputs = { cwd: box.work, env, assetsPath: box.env.AGENT_ORCHESTRATION_ASSETS ?? "" };
    const snapshot = () =>
      readdirSync(box.home, { recursive: true, encoding: "utf8" }).sort((a, b) =>
        a.localeCompare(b),
      );
    const before = snapshot();
    const native = join(new URL(".", import.meta.url).pathname, "../native.ts");
    for (const [command, args, diagnostic] of [
      ["report", report("ev-1", "ack").slice(1), pythonRegex("ledger")],
      ["handback", ["--ref", "item-1", "--query", "summary"], pythonRegex("ledger|JSON")],
      ["digest", ["--from", "codex", "--input", "bad.jsonl"], pythonRegex("invalid utf-8")],
      ["ledger-check", ["--ledger", box.ledger], pythonRegex("ledger")],
    ] as const) {
      const actual = runLedgerMutation(command, args, { ...inputs, skillVersion });
      const output = assertNativeRefusal(actual, command);
      assert.match(output, diagnostic);
      const cli = spawnSync(process.execPath, [native, command, ...args], {
        cwd: box.work,
        env,
        encoding: "utf8",
        timeout: 10_000,
      });
      assert.equal(cli.status, 1, cli.stdout + cli.stderr);
      assert.equal(cli.stdout + cli.stderr, output);
      assert.deepEqual(snapshot(), before);
      assert.deepEqual(readFileSync(box.ledger), broken);
    }
  } finally {
    rmSync(box.base, { recursive: true, force: true });
  }
});

for (const [name, assets] of [
  [
    "harness provider overrides",
    "providers:\n  - id: codex\nharnesses:\n  t3:\n    providers:\n      codex: {effort_key: reasoning_effort}\n",
  ],
  ["index timeout", "preferences: {ledger: {index_timeout_ms: 7000}}\n"],
  ["index retry minimum", "preferences: {ledger: {index_retry_min_us: 55}}\n"],
  ["index retry maximum", "preferences: {ledger: {index_retry_max_us: 750}}\n"],
  ["index rebuild attempts", "preferences: {ledger: {index_rebuild_attempts: 3}}\n"],
  ["underscore rotation size", "preferences: {ledger: {rotate_bytes: 1_000_000}}\n"],
] as const) {
  await test(`valid ${name} keeps report and handback on the compatibility path`, () => {
    const box = makeConfiguredBox();
    try {
      const assetsPath = join(box.home, "assets.yaml");
      writeFileSync(assetsPath, assets);
      const env = { ...box.env, T3CODE_THREAD_ID: "t-1" };
      for (const [command, ...args] of [
        report("ev-1", "ack"),
        ["handback", "--ref", "item-1", "--query", "summary"],
      ]) {
        const result = runLedgerMutation(command ?? "", args, {
          cwd: box.work,
          assetsPath,
          env,
          skillVersion,
        });
        assert.equal(result.status, "defer", JSON.stringify(result));
        assert.equal(readFileSync(box.ledger, "utf8"), recorded);
        const py = spawnSync(orch.file, [...orch.lead, command ?? "", ...args], {
          cwd: box.work,
          env,
          encoding: "utf8",
          timeout: 10_000,
        });
        assert.equal(py.status, command === "report" ? 0 : 1, py.stdout + py.stderr);
        assert.ok(
          py.stdout.includes(command === "report" ? "action: none" : "submit a receipt"),
          py.stdout + py.stderr,
        );
      }
    } finally {
      rmSync(box.base, { recursive: true, force: true });
    }
  });
}
