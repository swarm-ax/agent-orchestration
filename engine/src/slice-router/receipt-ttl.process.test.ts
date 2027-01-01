// Differential test for `review-round --selection` under each spelling of
// `preferences.selection.receipt_ttl_hours` (#617): the engine and Python over must-answer's host.

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test, { after } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { runOrchPython } from "../../tooling/python-oracle-worker.ts";
import { dispatchSliceB, type SliceCResult } from "./entry.ts";
import { buildHost, comparable, guardDefer, observe } from "./host-shape/tree.ts";

const base = mkdtempSync(join(tmpdir(), "receipt-ttl-"));
after(() => rmSync(base, { recursive: true, force: true }));
const box = join(base, "box");
const home = join(box, "home");
const work = join(box, "orchard");
const bin = join(base, "bin");
mkdirSync(bin);
writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n");
chmodSync(join(bin, "gh"), 0o755);

const env: Record<string, string> = {
  PATH: `${bin}:${process.env.PATH ?? ""}`,
  TMPDIR: tmpdir(),
  HOME: home,
  XDG_STATE_HOME: join(home, ".local/state"),
  XDG_CONFIG_HOME: join(home, ".config"),
  LANG: "C.UTF-8",
  CLAUDECODE: "1",
  CLAUDE_CODE_SESSION_ID: "00000000-0000-4000-8000-000000000001",
  T3CODE_THREAD_ID: "t-1",
};
for (const name of Object.keys(process.env)) delete process.env[name];
Object.assign(process.env, env);

const now = `${new Date(Date.now() - 60_000).toISOString().slice(0, 19)}+00:00`;
const ROW = ["review-round", "--ref", "item-7", "--selection", "sel-fixture-1"];

/** A fresh host whose receipt TTL is written as `ttl`. */
function build(ttl: string): void {
  buildHost(box, now, env.PATH ?? "");
  const path = join(home, ".config/agent-orchestration/assets.yaml");
  const text = readFileSync(path, "utf8");
  const next = text.replace("receipt_ttl_hours: 876000", `receipt_ttl_hours: ${ttl}`);
  assert.ok(next.includes(`receipt_ttl_hours: ${ttl}`));
  writeFileSync(path, next);
}

function port(): SliceCResult {
  const route = {
    assets: { preferences: { runtime: { engine: "ts" } } },
    env,
    nativeAvailable: true,
    nodeAvailable: true,
  };
  const [command = "", ...argv] = ROW;
  const before = process.cwd();
  process.chdir(work);
  try {
    return guardDefer(ROW, () => dispatchSliceB(command, argv, { cwd: work, route }));
  } finally {
    process.chdir(before);
  }
}

const huge = "9".repeat(400);
const INVALID = [
  "1.5 0.5 24.0 0.0 0 -0 -1 -1.5 2147483648 .nan .inf -.inf NaN Infinity 1e3 '24' x true false null",
  `"" ${huge} ${huge}.0`,
]
  .join(" ")
  .split(" ");
const CASES: [string, string][] = [
  ["876000", "run orch.py select"],
  ["2147483647", "run orch.py select"],
  ["1", "receipt expired"],
  ["0024", "receipt expired"],
  ["", "to a positive integer"],
];
for (const ttl of INVALID) CASES.push([ttl, "to a positive integer"]);

for (const [ttl, says] of CASES)
  void test(`receipt_ttl_hours: ${ttl.slice(0, 20)} (${ttl.length})`, () => {
    build(ttl);
    let result: SliceCResult | undefined;
    const engine = observe(box, work, env.PATH ?? "", ROW, () => {
      result = port();
      const done = result.status === "defer" ? undefined : result;
      return {
        code: done?.exitCode ?? null,
        stdout: done?.stdout ?? "",
        stderr: done?.stderr ?? "",
      };
    });
    assert.ok(result);
    assert.equal(result.status === "defer" ? result.reason : "", "");
    build(ttl);
    const python = observe(box, work, env.PATH ?? "", ROW, () => {
      const done = runOrchPython(ROW, {
        cwd: work,
        input: "",
        env: { ...env, PYTHONDONTWRITEBYTECODE: "1", _AO_HANDED_OFF: "1" },
        timeoutMs: PROCESS_HANG_TIMEOUT_MS,
        isolated: false,
        oracle: "",
      });
      return { code: done.status, stdout: done.stdout, stderr: done.stderr };
    });
    assert.deepEqual(comparable(engine, true), comparable(python, true));
    assert.ok(python.outcome.stdout.includes(says), python.outcome.stdout);
  });
