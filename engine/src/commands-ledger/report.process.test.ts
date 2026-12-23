import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runLedgerCommand } from "./entry.ts";

// Differential parity for `report`: the port runs in a child with the sandbox's environment (it
// writes only for its own caller) and must match orch.py's output and ledger rows.
const root = new URL("../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const entry = new URL("entry.ts", import.meta.url).href;
const DRIVER = `import { runLedgerCommand } from ${JSON.stringify(entry)};
const env = { cwd: process.cwd(), assetsPath: process.env.AGENT_ORCHESTRATION_ASSETS };
process.stdout.write(JSON.stringify(runLedgerCommand("report", process.argv.slice(1), env)));`;
const ROWS =
  '{"event":"report","repo":"else","ref":"e1"}\n{"event":"select","repo":"proj","ref":"e1"}';

type Box = { dir: string; work: string; ledger: string; env: Record<string, string> };
type Run = { status: string; exitCode: number; stdout: string; stderr: string; reason?: string };

function sandbox(ledger?: string, files: Record<string, string> = {}): Box {
  const dir = mkdtempSync(join(tmpdir(), "report-port-"));
  const home = join(dir, "home");
  const work = join(dir, "work");
  mkdirSync(home);
  mkdirSync(work);
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
    AO_HOST_ID: "host-1",
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  for (const args of [
    ["init", "-q"],
    ["remote", "add", "origin", "git@github.com:o/proj.git"],
  ])
    spawnSync("git", args, { cwd: work, env });
  for (const [name, body] of Object.entries(files)) writeFileSync(join(work, name), body);
  if (ledger !== undefined) writeFileSync(join(home, "ledger.jsonl"), ledger);
  return { dir, work, ledger: join(home, "ledger.jsonl"), env };
}

function port(box: Box, args: string[]): Run {
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", DRIVER, "--", ...args], {
    cwd: box.work,
    env: box.env,
    encoding: "utf8",
  });
  return JSON.parse(run.stdout) as Run;
}

function python(box: Box, args: string[]) {
  return spawnSync("python3", ["-I", orch, "report", ...args], {
    cwd: box.work,
    env: box.env,
    encoding: "utf8",
  });
}

/** The ledger with the two values each run mints blanked, key order kept. */
function rows(box: Box): string {
  if (!existsSync(box.ledger)) return "";
  const mask = (key: string, value: unknown) =>
    key === "ts" || key === "idempotency_key" ? "*" : value;
  return readFileSync(box.ledger, "utf8")
    .split("\n")
    .map((line) => (line.startsWith('{"') ? JSON.stringify(JSON.parse(line), mask) : line))
    .join("\n");
}

function compare(args: string[], ledger?: string): void {
  const [actualBox, expectedBox] = [sandbox(ledger), sandbox(ledger)];
  try {
    const actual = port(actualBox, args);
    const expected = python(expectedBox, args);
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.deepEqual(
      [actual.exitCode, actual.stdout, actual.stderr, rows(actualBox)],
      [expected.status, expected.stdout, expected.stderr, rows(expectedBox)],
    );
  } finally {
    for (const box of [actualBox, expectedBox]) rmSync(box.dir, { recursive: true, force: true });
  }
}

for (const kind of ["update", "ack", "resource-release", "no-reply"]) {
  await test(`records ${kind}`, () => {
    compare(["--event", "e1", "--kind", kind]);
    compare(["--event", "e1", "--kind", kind, "--now", "2026-02-03T04:05:06Z"], ROWS);
  });
}

await test("an event is recorded once across the two runtimes", () => {
  const args = ["--event", "e1", "--kind", "update"];
  for (const portFirst of [true, false]) {
    const box = sandbox();
    try {
      const run = () => (portFirst ? port(box, args) : python(box, args));
      const again = () => (portFirst ? python(box, args) : port(box, args));
      run();
      assert.equal(again().stdout, "action: none\n");
      assert.equal(
        rows(box)
          .split("\n")
          .filter((line) => line !== "").length,
        1,
      );
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  }
});

const POLICY = { "AGENTS.md": "## Orchestration\n- Report-acks: true\n" };
const deferred: Array<[string, string, string | undefined, Record<string, string>]> = [
  ["forge-like event", "pr-12", undefined, {}],
  ["malformed row", "e1", "bad\n", {}],
  ["repository policy", "e1", undefined, POLICY],
];
for (const [name, event, ledger, files] of deferred) {
  await test(`defers without writing: ${name}`, () => {
    const box = sandbox(ledger, files);
    try {
      const before = rows(box);
      assert.equal(port(box, ["--event", event, "--kind", "ack"]).status, "defer");
      assert.equal(rows(box), before);
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });
}

await test("defers for a caller whose environment is not this process's", () => {
  const box = sandbox();
  try {
    const env = { cwd: box.work, assetsPath: join(box.dir, "home", "assets.yaml") };
    const actual = runLedgerCommand("report", ["--event", "e1", "--kind", "ack"], env);
    assert.equal(actual.status, "defer", JSON.stringify(actual));
    assert.equal(existsSync(box.ledger), false);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});
