// Differential parity for `handback` repeated-flag (lastWins) semantics and fail-closed guards.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { storeReport } from "../receipt-archive.ts";
import { runLedgerCommand } from "./entry.ts";
import { assertNativeRefusal } from "./report-refusal-harness.test.ts";

const ORCH = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");

function sandbox(t: TestContext, configured = false) {
  const dir = mkdtempSync(join(tmpdir(), "handback-flags-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [home, work] = [join(dir, "home"), join(dir, "work")];
  mkdirSync(home);
  mkdirSync(work);
  const assetsPath = join(home, "assets.yaml");
  const env: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    HOME: home,
    AGENT_ORCHESTRATION_ASSETS: assetsPath,
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    ...(configured
      ? {
          XDG_CONFIG_HOME: join(home, "config"),
          XDG_STATE_HOME: join(home, "state"),
          AO_LEDGER_INDEX: "0",
        }
      : {}),
  };
  if (configured) {
    writeFileSync(assetsPath, "preferences: {handback: {summary_bytes: 512}}\n");
    mkdirSync(join(work, ".agents"), { recursive: true });
    writeFileSync(join(work, ".agents/orchestration.md"), "# Policy\n\n- Repo-name: proj\n");
  }
  for (const args of [
    ["init", "-q"],
    ["remote", "add", "origin", "git@github.com:o/proj.git"],
  ])
    spawnSync("git", args, { cwd: work, env });
  const paths = { cwd: work, assetsPath, env };
  return { dir, home, work, env, paths };
}

function seedReceipt(home: string): void {
  const ledger = join(home, "ledger.jsonl");
  const directory = ledger + ".receipts";
  mkdirSync(directory, { mode: 0o700 });
  const sidecar = storeReport(
    directory,
    Buffer.from(
      JSON.stringify({
        STATUS: "BLOCKED",
        PR: null,
        HEAD: null,
        CHECKS: "passed",
        OBSTACLES: ["need input"],
        VERIFICATION: [],
        SUMMARY: "waiting",
      }),
    ),
  );
  const pointer = storeReport(directory, Buffer.from("STATUS: BLOCKED\n"));
  writeFileSync(
    ledger,
    JSON.stringify({
      event: "handback-receipt",
      repo: "proj",
      ref: "item-1",
      check: "no-head",
      pointer,
      sidecar,
      run_id: "run-2",
    }) + "\n",
  );
}

function compareHandled(t: TestContext, args: string[], setup?: (home: string) => void): void {
  const box = sandbox(t, setup !== undefined);
  setup?.(box.home);
  const actual = runLedgerCommand("handback", args, box.paths);
  const expected = spawnSync("python3", ["-I", ORCH, "handback", ...args], {
    cwd: box.work,
    env: box.env,
    encoding: "utf8",
  });
  assert.equal(actual.status, "handled", JSON.stringify(actual));
  assert.deepEqual(
    [actual.exitCode, actual.stdout, actual.stderr],
    [expected.status, expected.stdout, expected.stderr],
  );
}

void test("handback repeated --ref uses last value (parity with orch.py)", (t) => {
  compareHandled(t, ["--ref", "   ", "--ref", "item-1", "--report", "missing.md"]);
  compareHandled(t, ["--ref", "item-0", "--ref", "item-1", "--report", "missing.md"]);
});

void test("handback repeated --report uses last value (parity with orch.py)", (t) => {
  compareHandled(t, ["--ref", "item-1", "--report", "first.md", "--report", "second.md"]);
});

void test("handback repeated --query and --run-id use last value (parity with orch.py)", (t) => {
  compareHandled(
    t,
    [
      "--ref",
      "item-1",
      "--query",
      "errors",
      "--query",
      "summary",
      "--run-id",
      "run-1",
      "--run-id",
      "run-2",
    ],
    seedReceipt,
  );
});

void test("handback refuses an invalid earlier repeated flag", (t) => {
  const box = sandbox(t);
  const cases = [
    ["--ref", "item-1", "--query", "bogus", "--query", "summary"],
    ["--ref", "", "--ref", "item-1", "--report", "missing.md"],
    ["--ref", "item-1", "--receipt", "", "--receipt", "r.json", "--report", "missing.md"],
  ];
  for (const args of cases) {
    const actual = runLedgerCommand("handback", args, box.paths);
    assertNativeRefusal(actual, `${args.join(" ")}: expected defer, got ${JSON.stringify(actual)}`);
  }
});

void test("handback blank --ref matches orch.py with and without --report", (t) => {
  compareHandled(t, ["--ref", " "]);
  compareHandled(t, ["--ref", "   ", "--report", "missing.md", "--design-block"]);
  compareHandled(t, ["--ref", " ", "--effective", "p:m@low", "--repo", "proj"]);
});

void test("handback missing report preserves all flags in Python order (parity)", (t) => {
  const box = sandbox(t);
  const args = [
    "--ref",
    "item-1",
    "--report",
    "missing.md",
    "--receipt",
    "r.json",
    "--now",
    "2026-01-01T00:00:00Z",
    "--ledger",
    "l.jsonl",
    "--catalog",
    "c.yaml",
    "--assets",
    join(box.home, "alt-assets.yaml"),
    "--candidates",
    "p:m",
    "--effective",
    "p:m@low",
    "--run-id",
    "R1",
    "--repo-dir",
    box.work,
    "--repo",
    "proj",
    "--expect-pr",
    "--design-block",
  ];
  const actual = runLedgerCommand("handback", args, box.paths);
  const expected = spawnSync("python3", ["-I", ORCH, "handback", ...args], {
    cwd: box.work,
    env: box.env,
    encoding: "utf8",
  });
  assert.equal(actual.status, "handled", JSON.stringify(actual));
  assert.deepEqual(
    [actual.exitCode, actual.stdout, actual.stderr],
    [expected.status, expected.stdout, expected.stderr],
  );
});

void test("handback repeated newly ported flags use last value (parity)", (t) => {
  compareHandled(t, [
    "--ref",
    "item-1",
    "--report",
    "missing.md",
    "--repo",
    "old",
    "--repo",
    "proj",
    "--effective",
    "bad",
    "--effective",
    "p:m@low",
    "--candidates",
    "a:b",
    "--candidates",
    "p:m",
    "--catalog",
    "a.yaml",
    "--catalog",
    "b.yaml",
    "--ledger",
    "a.jsonl",
    "--ledger",
    "b.jsonl",
    "--now",
    "2026-01-01T00:00:00Z",
    "--now",
    "2026-02-02T00:00:00Z",
  ]);
});

void test("handback --repo-dir invalid path matches orch.py", (t) => {
  const box = sandbox(t);
  const notADir = join(box.work, "file.txt");
  writeFileSync(notADir, "hi\n");
  for (const args of [
    ["--ref", "item-1", "--query", "errors", "--repo-dir", join(box.work, "missing-dir")],
    ["--ref", "item-1", "--report", "missing.md", "--repo-dir", notADir, "--design-block"],
  ]) {
    const actual = runLedgerCommand("handback", args, box.paths);
    const expected = spawnSync("python3", ["-I", ORCH, "handback", ...args], {
      cwd: box.work,
      env: box.env,
      encoding: "utf8",
    });
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.deepEqual(
      [actual.exitCode, actual.stdout, actual.stderr],
      [expected.status, expected.stdout, expected.stderr],
    );
  }
});

void test("handback validates --effective and preserves non-logging report flags", (t) => {
  const box = sandbox(t);
  writeFileSync(join(box.work, "r.md"), "STATUS: DONE\n");
  writeFileSync(box.paths.assetsPath, "providers:\n  - id: openai\n");
  const cases = [
    ["--ref", "item-1", "--report", "r.md", "--effective", "openai:gpt-5@low"],
    ["--ref", "item-1", "--report", "r.md", "--effective", "bogus"],
    ["--ref", "item-1", "--report", "r.md", "--run-id", "a b", "--effective", "bogus"],
    ["--ref", "item-1", "--report", "r.md", "--effective", "bogus", "--design-block"],
    [
      "--ref",
      "item-1",
      "--report",
      "r.md",
      "--candidates",
      "openai:gpt-5",
      "--catalog",
      "c.yaml",
      "--ledger",
      "l.jsonl",
      "--now",
      "2026-01-01T00:00:00Z",
      "--assets",
      box.paths.assetsPath,
    ],
  ];
  for (const args of cases) {
    const actual = runLedgerCommand("handback", args, box.paths);
    const expected = spawnSync("python3", ["-I", ORCH, "handback", ...args], {
      cwd: box.work,
      env: box.env,
      encoding: "utf8",
    });
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.deepEqual(
      [actual.exitCode, actual.stdout, actual.stderr],
      [expected.status, expected.stdout, expected.stderr],
    );
  }
});

void test("handback --query accepts unused metadata flags (parity)", (t) => {
  compareHandled(
    t,
    [
      "--ref",
      "item-1",
      "--query",
      "summary",
      "--effective",
      "p:m@low",
      "--candidates",
      "p:m",
      "--catalog",
      "c.yaml",
      "--now",
      "2026-01-01T00:00:00Z",
    ],
    seedReceipt,
  );
});

void test("handback still defers when flags alter resolution, ledger, or intake", (t) => {
  const box = sandbox(t);
  writeFileSync(
    join(box.work, "r.md"),
    "STATUS: DONE\nPR https://github.com/o/proj/pull/3, head 0123abc\n",
  );
  writeFileSync(
    join(box.work, "receipt.md"),
    'STATUS: BLOCKED\n```orch-receipt\n{"STATUS":"BLOCKED"}\n```\n',
  );
  const cases = [
    ["--ref", "item-1", "--query", "errors", "--repo", "proj"],
    ["--ref", "item-1", "--query", "errors", "--repo-dir", box.work],
    ["--ref", "item-1", "--query", "errors", "--ledger", "alt.jsonl"],
    ["--ref", "item-1", "--report", "r.md", "--repo-dir", box.work],
    ["--ref", "item-1", "--report", "r.md", "--repo", "proj"],
    ["--ref", "item-1", "--report", "r.md", "--expect-pr", "--repo", "proj"],
    ["--ref", "item-1", "--report", "receipt.md", "--candidates", "p:m"],
    ["--ref", "item-1", "--report", "missing.md", "--repo-dir", "~/repo"],
    ["--ref", "item-1", "--report", "missing.md", "--repo-dir", "a/../b"],
    ["--ref", "item-1", "--report", "missing.md", "--assets", "~/assets.yaml"],
    ["--ref", "item-1", "--report", "missing.md", "--assets", "a/../assets.yaml"],
    ["--ref", "item-1", "--report", "-"],
  ];
  for (const args of cases) {
    const actual = runLedgerCommand("handback", args, box.paths);
    const expandedAssets = args.at(-1) === "~/assets.yaml";
    const pathRefusal =
      args.includes("~/repo") || (args.includes("--repo-dir") && args.includes("a/../b"));
    if (expandedAssets) {
      assert.equal(actual.status, "handled");
      assert.equal(actual.exitCode, 1);
      assert.ok(actual.stdout.includes("a readable report"));
    } else if (pathRefusal) assertNativeRefusal(actual);
    else assert.equal(actual.status, "defer", JSON.stringify(actual));
  }
});

void test("handback refuses blank earlier path flags (differential parity with orch.py)", (t) => {
  const box = sandbox(t, true);
  seedReceipt(box.home);
  const cases: { name: string; args: string[]; pyExit: number }[] = [
    {
      name: "blank --report before valid --report",
      args: ["--ref", "item-1", "--report", " ", "--report", "r.txt"],
      pyExit: 1,
    },
    {
      name: "blank --receipt before valid --receipt",
      args: ["--ref", "item-1", "--report", "r.txt", "--receipt", " ", "--receipt", "r.json"],
      pyExit: 1,
    },
    {
      name: "blank --assets before valid --assets",
      args: [
        "--ref",
        "item-1",
        "--query",
        "summary",
        "--assets",
        " ",
        "--assets",
        box.paths.assetsPath,
      ],
      pyExit: 1,
    },
    {
      name: "blank --assets",
      args: ["--ref", "item-1", "--report", "missing.md", "--assets", " "],
      pyExit: 1,
    },
    {
      name: "blank --catalog",
      args: ["--ref", "item-1", "--report", "missing.md", "--catalog", " "],
      pyExit: 1,
    },
    {
      name: "blank --ledger",
      args: ["--ref", "item-1", "--report", "missing.md", "--ledger", " "],
      pyExit: 1,
    },
    {
      name: "blank --repo-dir",
      args: ["--ref", "item-1", "--report", "missing.md", "--repo-dir", " "],
      pyExit: 1,
    },
    {
      name: "blank --catalog before valid --catalog",
      args: ["--ref", "item-1", "--report", "missing.md", "--catalog", " ", "--catalog", "c"],
      pyExit: 1,
    },
    {
      name: "blank --ref with blank --ledger",
      args: ["--ref", " ", "--ledger", " "],
      pyExit: 1,
    },
    {
      name: "equals form blank --ledger",
      args: ["--ref", "item-1", "--report", "missing.md", "--ledger= "],
      pyExit: 1,
    },
  ];
  for (const tc of cases) {
    const actual = runLedgerCommand("handback", tc.args, box.paths);
    assertNativeRefusal(actual, `${tc.name}: expected defer, got ${JSON.stringify(actual)}`);
    const expected = spawnSync("python3", ["-I", ORCH, "handback", ...tc.args], {
      cwd: box.work,
      env: box.env,
      encoding: "utf8",
    });
    assert.equal(
      expected.status,
      tc.pyExit,
      `${tc.name}: unexpected Python exit ${expected.status}: ${expected.stderr}`,
    );
  }
});

void test("handback defers when earlier --ref is a URL (preserves credential advisory)", (t) => {
  const box = sandbox(t, true);
  seedReceipt(box.home);
  const args = [
    "--ref",
    "https://u:p@github.com/o/r/issues/1",
    "--ref",
    "item-1",
    "--query",
    "summary",
  ];
  const actual = runLedgerCommand("handback", args, box.paths);
  assert.equal(actual.status, "defer", JSON.stringify(actual));
  const expected = spawnSync("python3", ["-I", ORCH, "handback", ...args], {
    cwd: box.work,
    env: box.env,
    encoding: "utf8",
  });
  assert.ok(
    expected.stderr.includes("advisory: removed URL credentials"),
    `expected credential advisory on stderr, got: ${expected.stderr}`,
  );
});
