import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runLedgerCommand } from "./entry.ts";

// Differential parity for `report`: the port runs in a child that has its own environment and is
// handed the caller's, and must answer as orch.py does under the caller's. It never writes.
const root = new URL("../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const mutation = new URL("../commands/ledger/entry.ts", import.meta.url).href;
const DRIVER = `import { runLedgerMutation } from ${JSON.stringify(mutation)};
const env = { ...process.env, ...JSON.parse(process.argv[1]) };
const inputs = { cwd: process.cwd(), assetsPath: env.AGENT_ORCHESTRATION_ASSETS, env, skillVersion: "0.0.0" };
process.stdout.write(JSON.stringify(runLedgerMutation("report", process.argv.slice(2), inputs)));`;
const ROWS =
  '{"event":"report","repo":"else","ref":"e1"}\n{"event":"select","repo":"proj","ref":"e1"}';
/** A caller whose Git reports another repository, on another host and in another time zone. */
const CALLER = {
  AO_HOST_ID: "caller-host",
  TZ: "XST5:30",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "remote.origin.url",
  GIT_CONFIG_VALUE_0: "git@github.com:o/caller.git",
};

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
    AO_HOST_ID: "process-host",
    TZ: "UTC",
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

function inSandbox(run: (box: Box) => void, ledger?: string, files?: Record<string, string>): void {
  const box = sandbox(ledger, files);
  try {
    run(box);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
}

function port(box: Box, event: string, kind: string, caller: Record<string, string> = {}): Run {
  const argv = [JSON.stringify(caller), "--event", event, "--kind", kind];
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", DRIVER, "--", ...argv], {
    cwd: box.work,
    env: box.env,
    encoding: "utf8",
  });
  return JSON.parse(run.stdout) as Run;
}

function python(box: Box, event: string, kind: string, caller: Record<string, string> = {}) {
  const run = spawnSync("python3", ["-I", orch, "report", "--event", event, "--kind", kind], {
    cwd: box.work,
    env: { ...box.env, ...caller },
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  return run;
}

const bytes = (box: Box): string | null =>
  existsSync(box.ledger) ? readFileSync(box.ledger, "utf8") : null;

/** The port defers and the ledger keeps its bytes, timestamps included. */
function defers(box: Box, event: string, kind: string, caller?: Record<string, string>): void {
  const before = bytes(box);
  const actual = port(box, event, kind, caller);
  assert.equal(actual.status, "defer", JSON.stringify(actual));
  assert.equal(bytes(box), before);
}

/** The port answers as Python does for a recorded event, and leaves the ledger as it is. */
function answers(box: Box, event: string, kind: string, caller?: Record<string, string>): void {
  const before = bytes(box);
  const actual = port(box, event, kind, caller);
  assert.equal(actual.status, "handled", JSON.stringify(actual));
  assert.equal(bytes(box), before);
  const expected = python(box, event, kind, caller);
  assert.deepEqual(
    [actual.exitCode, actual.stdout, actual.stderr],
    [expected.status, expected.stdout, expected.stderr],
  );
}

for (const kind of ["update", "ack", "resource-release", "no-reply"]) {
  await test(`a new ${kind} event is Python's to append`, () => {
    inSandbox((box) => defers(box, "e1", kind));
    inSandbox((box) => defers(box, "e1", kind), ROWS);
  });
  await test(`a recorded ${kind} event answers like Python`, () => {
    inSandbox((box) => {
      python(box, "e1", kind);
      answers(box, "e1", kind);
    });
  });
}

await test("the caller's Git decides the repository", () => {
  inSandbox((box) => {
    python(box, "e1", "update", CALLER);
    assert.ok((bytes(box) ?? "").includes('"repo":"caller"'));
    answers(box, "e1", "update", CALLER);
  });
  // Recorded under the process's repository only: a new event for the caller.
  inSandbox((box) => {
    python(box, "e1", "update");
    defers(box, "e1", "update", CALLER);
  });
});

await test("no row is stamped with a host or clock of the engine's", () => {
  inSandbox((box) => defers(box, "e2", "update", CALLER));
  inSandbox((box) => {
    python(box, "e1", "ack", { TZ: "XST5:30" });
    assert.ok((bytes(box) ?? "").includes('-05:30","repo"'), bytes(box) ?? "");
    answers(box, "e1", "ack", { TZ: "XST5:30" });
    defers(box, "e2", "ack", { TZ: "XST5:30" });
  });
});

await test("a subdirectory answers for its checkout, relative Git selectors defer", () => {
  inSandbox((box) => {
    python(box, "e1", "update");
    const sub = { ...box, work: join(box.work, "sub") };
    mkdirSync(sub.work);
    answers(sub, "e1", "update");
    const selectors = { GIT_DIR: "../.git", GIT_WORK_TREE: ".." };
    defers(sub, "e1", "update", selectors);
    // Python resolves another repository from the root: the event is new there.
    assert.ok(python(sub, "e1", "update", selectors).stdout.includes("report once"));
  });
});

await test("a report lock Python cannot open, or must create, defers", () => {
  const replace: Array<(lock: string) => void> = [
    (lock) => mkdirSync(lock),
    (lock) => symlinkSync("missing/target", lock),
    () => {},
  ];
  for (const [at, put] of replace.entries())
    inSandbox((box) => {
      python(box, "e1", "update");
      const lock = `${box.ledger}.reports.lock`;
      rmSync(lock);
      put(lock);
      defers(box, "e1", "update");
      if (at > 0) return;
      const refused = spawnSync(
        "python3",
        ["-I", orch, "report", "--event", "e1", "--kind", "ack"],
        {
          cwd: box.work,
          env: box.env,
          encoding: "utf8",
        },
      );
      assert.equal(refused.status, 1);
      assert.ok(refused.stdout.includes("restore ledger access"), refused.stdout);
    });
});

await test("a report SQLite lock Python cannot open, or must create, defers", () => {
  const replace: Array<(lock: string) => void> = [
    (lock) => mkdirSync(lock),
    (lock) => symlinkSync("missing/target", lock),
    () => {},
  ];
  for (const put of replace)
    inSandbox((box) => {
      python(box, "e1", "update");
      const lock = `${box.ledger}.reports.lock.sqlite`;
      rmSync(lock, { recursive: true, force: true });
      put(lock);
      defers(box, "e1", "update");
    });
});

const RECORDED = '{"event":"report","repo":"proj","ref":"e1"}\n';
const POLICY = { "AGENTS.md": "## Orchestration\n- Report-acks: true\n" };
const deferred: Array<[string, string, string, Record<string, string>]> = [
  ["forge-like event", "pr-12", RECORDED, {}],
  ["malformed row", "e1", `bad\n${RECORDED}`, {}],
  ["torn last row", "e1", `${RECORDED}{"eve`, {}],
  ["repository policy", "e1", RECORDED, POLICY],
];
for (const [name, event, ledger, files] of deferred) {
  await test(`defers without writing: ${name}`, () => {
    inSandbox((box) => defers(box, event, "ack"), ledger, files);
  });
}

await test("defers when the caller's environment is not given", () => {
  inSandbox((box) => {
    const paths = { cwd: box.work, assetsPath: box.env.AGENT_ORCHESTRATION_ASSETS ?? "" };
    const actual = runLedgerCommand("report", ["--event", "e1", "--kind", "ack"], paths);
    assert.equal(actual.status, "defer", JSON.stringify(actual));
  }, RECORDED);
});
