import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import {
  binding,
  done,
  effective,
  fixtureRoot,
  sandbox,
  selection,
  snapshot,
  type Case,
  type Row,
} from "../../tooling/test-fixtures/handback-b2.fixture.ts";
import { runLedgerMutation } from "../commands/ledger/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { logCommand } from "./handback-actions.ts";

const orch = new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;

void test("an implicit handback clock includes the completion when the ledger read crosses a second", (t) => {
  const box = sandbox(fixtureRoot(t), "ts", { rows: [done, selection, binding] });
  const nowFlag = box.args.indexOf("--now");
  box.args.splice(nowFlag, 2);
  box.env.TZ = process.env.TZ;
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-30T12:00:59.999Z") });
  const open = fs.openSync;
  const delayed = t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
    if (args[0] === box.ledger) t.mock.timers.setTime(Date.parse("2026-12-30T12:01:00.010Z"));
    return open(...args);
  });
  syncBuiltinESMExports();
  try {
    const actual = runLedgerMutation("handback", box.args, box.paths);
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.match(actual.stdout, pythonRegex(String.raw`action: orch\.py escalate`));
    assert.equal(snapshot(box).rows.length, 4);
  } finally {
    delayed.mock.restore();
    syncBuiltinESMExports();
  }
});

function compare(
  t: TestContext,
  example: Case,
  setup?: (box: ReturnType<typeof sandbox>) => void,
): void {
  const base = fixtureRoot(t);
  const py = sandbox(base, "py", example);
  const tsBox = sandbox(base, "ts", example);
  setup?.(py);
  setup?.(tsBox);
  const expected = spawnSync("python3", ["-IB", orch, "handback", ...py.args], {
    cwd: py.work,
    env: py.env,
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.ifError(expected.error);
  assert.equal(expected.status, 0, expected.stdout + expected.stderr);
  if (example.output !== undefined) assert.match(expected.stdout, example.output);
  const actual = runLedgerMutation("handback", tsBox.args, tsBox.paths);
  assert.equal(actual.status, "handled", JSON.stringify(actual));
  assert.deepEqual(
    [actual.exitCode, actual.stdout, actual.stderr],
    [expected.status, expected.stdout.replaceAll(py.home, tsBox.home), expected.stderr],
  );
  const stored = snapshot(tsBox);
  assert.deepEqual(stored, snapshot(py));
  assert.equal(stored.rows.length, example.rows.length + Number(example.writes ?? false));
  assert.equal(
    stored.files.includes("ledger.jsonl.write.lock.sqlite"),
    example.lock ?? example.writes ?? false,
  );
}

function gitFixture(box: ReturnType<typeof sandbox>, cwd: string, ...args: string[]): void {
  const stamp = "2026-12-30T12:00:00Z";
  const result = spawnSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args],
    {
      cwd,
      env: { ...box.env, GIT_AUTHOR_DATE: stamp, GIT_COMMITTER_DATE: stamp },
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 0, result.stderr);
}

void test("completion records the head of --repo-dir instead of the caller's checkout", (t) =>
  compare(
    t,
    {
      rows: [selection, binding],
      writes: true,
      flags: ["--repo-dir", "worker"],
      output: pythonRegex("logged complete"),
    },
    (box) => {
      gitFixture(box, box.work, "init", "-q");
      gitFixture(box, box.work, "commit", "--allow-empty", "-qm", "caller");
      gitFixture(box, box.work, "init", "-q", "worker");
      gitFixture(box, join(box.work, "worker"), "commit", "--allow-empty", "-qm", "worker");
    },
  ));

const pullUrl = "https://github.com/acme/project/pull/7";
void test("a blocked report without an attributable run preserves the verified checkout's PR URL in its retry", (t) =>
  compare(
    t,
    {
      rows: [],
      status: "BLOCKED",
      flags: ["--ref", pullUrl, "--repo-dir", "."],
      output: pythonRegex(
        String.raw`--ref https://github\.com/acme/project/pull/7 --run-id '<run-id>'`,
      ),
    },
    (box) => {
      gitFixture(box, box.work, "init", "-q");
      gitFixture(box, box.work, "remote", "add", "origin", "git@github.com:acme/project.git");
    },
  ));

void test("a retry preserves a URL only for its own ledger key", () => {
  const command = logCommand(
    { ref: pullUrl, flags: new Map(), designBlock: false },
    "project",
    "github.com/acme/project#7",
    "",
    "",
  );
  assert.match(command, pythonRegex(String.raw`--ref 'github\.com/acme/project#7' --run-id`));
});

// Route | Decision and effects | No write lock on manual or unmodelled input.
// Completion | One append for a new turn, no second append for the same outcome and run.
// Observation | Global demotion and item continuation use different keys. Ordinary reads never lock.
// Binding | Only a matching active rung binds. Invalid, stale or mismatched evidence cannot bind.
const cases: Record<string, Case> = {
  "selection then verified binding records the same completion": {
    rows: [selection, binding],
    writes: true,
    output: pythonRegex(String.raw`continue \(1 of 2\)`),
  },
  "explicit attribution records without a selection": {
    rows: [],
    flags: ["--run-id", "turn-a", "--effective", effective],
    writes: true,
    output: pythonRegex(String.raw`warning: complete.*no earlier select`),
  },
  "design block records and uses inherited escalation fields": {
    rows: [selection, binding],
    status: "BLOCKED",
    flags: ["--design-block"],
    writes: true,
    output: pythonRegex(String.raw`--complexity hard --risk high`),
  },
  "replay with an explicit run keeps the earlier completion": {
    rows: [selection, binding, { ...done, run_id: "turn-a" }],
    flags: ["--run-id", "turn-a"],
    lock: true,
    output: pythonRegex(String.raw`handback turn-a is already logged`),
  },
  "an older handback for the item reaches escalation": {
    rows: [done, selection, binding],
    writes: true,
    output: pythonRegex(String.raw`action: orch.py escalate`),
  },
  "a different item contributes only to global demotion": {
    rows: [{ ...done, ref: "item-b" }, selection, binding],
    writes: true,
    output: pythonRegex(String.raw`select would demote[^\n]*\naction: continue \(1 of 2\)`),
  },
  "a different rung cannot bind": {
    rows: [selection, { ...binding, effective: "p:other@high" }],
    output: pythonRegex(String.raw`--run-id '<run-id>' --effective '<provider:model@effort>'`),
  },
  "a verified row alone cannot bind": {
    rows: [binding],
    output: pythonRegex(String.raw`--effective '<provider:model@effort>'`),
  },
  "an unbound receipt can still observe the global threshold": {
    rows: [done, { ...done, ref: "item-b" }, selection],
    output: pythonRegex(String.raw`select would demote[^\n]*\nadvisory: item-a`),
  },
  "zero threshold skips observation": {
    rows: [done, selection, binding],
    select: "early_handback_limit: 0",
    writes: true,
    output: pythonRegex(String.raw`action: continue on`),
  },
  "manual configuration still observes without taking the write lock": {
    rows: [done, { ...done, ref: "item-b" }, selection, binding],
    auto: "false",
    output: pythonRegex(
      String.raw`select would demote[^\n]*\nadvisory: item-a: preferences.handback.auto_classify is false`,
    ),
  },
};

for (const [name, example] of Object.entries(cases)) void test(name, (t) => compare(t, example));

function withValue(row: Row, field: string, value: string): string {
  const encoded = JSON.stringify({ ...row, [field]: "fixture-value" });
  return encoded.replace('"fixture-value"', value);
}

const empties = ["[]", "{}", '""', "0", "0.0", "null"];
for (const value of empties) {
  void test(`empty selection effective ${value} falls back to its three fields`, (t) =>
    compare(t, {
      rows: [withValue(selection, "effective", value), binding],
      writes: true,
      output: pythonRegex(String.raw`continue \(1 of 2\)`),
    }));
  for (const field of ["repo", "ref", "event", "ts", "worker_run", "result", "effective"]) {
    void test(`empty dispatch ${field} ${value} cannot bind`, (t) =>
      compare(t, {
        rows: [selection, withValue(binding, field, value)],
        output: pythonRegex(String.raw`--run-id '<run-id>' --effective p:m@high`),
      }));
  }
  void test(`empty count-design-blocks preference ${value} excludes design blocks`, (t) =>
    compare(t, {
      rows: [{ ...done, outcome: "blocked-design" }, selection, binding],
      select: `count_design_blocks: ${value}`,
      writes: true,
      output: pythonRegex(String.raw`continue \(1 of 2\)`),
    }));
}

for (const value of empties) {
  void test(`verified dispatch role ${value} does not determine binding`, (t) =>
    compare(t, {
      rows: [selection, withValue(binding, "role", value)],
      writes: true,
      output: pythonRegex(String.raw`continue \(1 of 2\)`),
    }));
  for (const field of ["provider", "model", "effort"]) {
    void test(`empty seed ${field} ${value} cannot supply a fallback rung`, (t) =>
      compare(t, {
        rows: [withValue(selection, field, value), binding],
        output: pythonRegex(String.raw`--effective '<provider:model@effort>'`),
      }));
  }
  for (const field of [
    "run_id",
    "role",
    "ts",
    "event",
    "outcome",
    "effective",
    "ref",
    "ref_identity",
    "repo",
  ]) {
    const counts = ["run_id", "role", "ref_identity", "repo"].includes(field);
    void test(`observation with completion ${field} ${value}`, (t) =>
      compare(t, {
        rows: [withValue(done, field, value), selection, binding],
        select: "early_handback_limit: 3",
        writes: true,
        output: pythonRegex(String.raw`continue \(${counts ? 2 : 1} of 3\)`),
      }));
  }
  for (const field of ["complexity", "risk"]) {
    void test(`empty ${field} ${value} uses an escalation placeholder`, (t) =>
      compare(t, {
        rows: [selection, withValue(binding, field, value)],
        status: "BLOCKED",
        writes: true,
        output: pythonRegex(String.raw`--${field} '<${field}>'`),
      }));
  }
  for (const flag of ["auto_classify", "early_handback_limit", "early_handback_window_hours"]) {
    void test(`empty preference ${flag} ${value}`, (t) =>
      compare(t, {
        rows: [selection, binding],
        writes: true,
        ...(flag === "auto_classify" ? { auto: value } : { select: `${flag}: ${value}` }),
        output: pythonRegex(
          value === "0" && flag === "early_handback_limit"
            ? "action: continue on"
            : String.raw`action: continue \(1 of 2\)`,
        ),
      }));
  }
}
