// Every way land-check approves prints `retro due` where Python does (#617 C1-B5a).
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { landCheckCmd } from "./entry-p9b.ts";
import { git, makeAdapter, runPy } from "./node-compositor-fixture.test.ts";
import {
  approves,
  filing,
  type Fixture,
  friction,
  preferences,
  type Row,
  TWELVE,
} from "./retro-advisory-fixture.test.ts";
import { ledger, paths, samePython, setup } from "./review-only-fixture.test.ts";

const DUE =
  "advisory: retro due for demo (12 new friction row(s), 4 P2, 8 P3); run orch.py retro-check";
/** The first word of each line: the order of the reminders, the status and the action. */
const order = (stdout: string): string[] =>
  stdout
    .trimEnd()
    .split("\n")
    .map((line) => (line.includes(DUE) ? "retro" : (line.split(" ")[0] ?? "")));

void test("review-only approval", (t) => {
  const fx = setup(t);
  approves(fx, TWELVE, DUE);
});

void test("review-only approval without a merge queue", (t) => {
  const fx = setup(t, "org/demo", "");
  const { exitCode, stdout } = samePython(fx, [...TWELVE, fx.clean]);
  assert.equal(exitCode, 0, stdout);
  assert.deepEqual(order(stdout).slice(-2), ["retro", "action:"]);
});

void test("--operation without --target or --adapter approves locally, then holds", (t) => {
  const fx = setup(t);
  const { exitCode, stdout } = samePython(fx, [...TWELVE, fx.clean], ["--operation", "merge"]);
  assert.equal(exitCode, 3, stdout);
  assert.ok(stdout.includes(DUE), stdout);
  assert.ok(stdout.trimEnd().split("\n").at(-1)?.startsWith("held: ") === true, stdout);
});

void test("--write-receipt and one-call --operation merge through an adapter", (t) => {
  const fx = setup(t);
  const adapted = paths(fx)[1];
  assert.ok(adapted);
  const written = samePython(fx, [...TWELVE, fx.clean], adapted.flags);
  assert.equal(written.exitCode, 0, written.stdout);
  assert.deepEqual(order(written.stdout).slice(-2), ["retro", "action:"]);
  const queued = samePython(fx, [...TWELVE, fx.clean], adapted.merge);
  assert.equal(queued.exitCode, 0, queued.stdout);
  assert.deepEqual(order(queued.stdout).slice(-2), ["retro", "queued"]);
});

/** The adapter's answers to `read`, `status`, `queue` and `merge` for the fixture's pull. */
function adapterFlags(fx: Fixture, queue: boolean): string[] {
  const range = { repo: "github.com/org/demo", target: fx.target, base: fx.base, head: fx.head };
  const read = JSON.stringify({ ...range, base_ref: "main", draft: false, merge_queue: queue });
  const adapter = makeAdapter(
    join(fx.dir, "lander"),
    `print(json.dumps({"read": json.loads(${JSON.stringify(read)}), ` +
      `"status": {"status": "not admitted"}, "queue": {"status": "pending"}, ` +
      `"merge": {"status": "merged"}}[req["operation"]]))`,
  );
  return ["--target", fx.target, "--adapter", adapter];
}

/** Writes a receipt, then lands with it, each engine on its own ledger. */
function landsWithReceipt(fx: Fixture, rows: readonly Row[], flags: readonly string[]): string {
  const receipt = join(fx.dir, "receipt.json");
  const calls = [
    ["--write-receipt", receipt],
    ["--receipt", receipt, "--operation", "merge"],
  ];
  const run = (name: string, land: (args: string[]) => ReturnType<typeof runPy>) => {
    const path = ledger(fx, name, rows);
    rmSync(receipt, { force: true });
    return calls.map((call) => {
      const answer = land([...fx.args, ...flags, ...call, "--ledger", path]);
      return { ...answer, stdout: answer.stdout.replaceAll(path, "LEDGER") };
    });
  };
  const python = run("py.jsonl", (args) => runPy(args, fx.repo, fx.env));
  const engine = run("ts.jsonl", (args) => {
    const answer = landCheckCmd(args, fx.options);
    assert.ok(answer.status === "handled", JSON.stringify(answer));
    return { exitCode: answer.exitCode, stdout: answer.stdout, stderr: answer.stderr };
  });
  assert.deepEqual(engine, python);
  const last = python[1];
  assert.equal(last?.exitCode, 0, JSON.stringify(python));
  return last.stdout;
}

void test("--receipt --operation merge queues", (t) => {
  const fx = setup(t);
  const stdout = landsWithReceipt(fx, [...TWELVE, fx.clean], adapterFlags(fx, true));
  assert.deepEqual(order(stdout).slice(-3), ["status:", "retro", "action:"]);
});

void test("--receipt and one-call merges without a queue", (t) => {
  const fx = setup(t, "org/demo", "");
  const flags = adapterFlags(fx, false);
  const stdout = landsWithReceipt(fx, [...TWELVE, fx.clean], flags);
  assert.deepEqual(order(stdout).slice(-2), ["retro", "action:"]);
  // A second worktree on the head makes Python advise about it after the retro.
  git(fx.repo, ["worktree", "add", "--detach", join(fx.dir, "extra"), fx.head]);
  const once = samePython(fx, [...TWELVE, fx.clean], [...flags, "--operation", "merge"]);
  assert.equal(once.exitCode, 0, once.stdout);
  const shown = order(once.stdout);
  assert.equal(shown.at(-1), "merged", once.stdout);
  assert.ok(shown.includes("retro"), once.stdout);
});

void test("a held landing prints no retro advisory", (t) => {
  const fx = setup(t);
  for (const flags of [[], ["--operation", "merge"]]) {
    const { exitCode, stdout } = samePython(
      fx,
      [...TWELVE, { ...fx.clean, result: "blocking" }],
      flags,
    );
    assert.equal(exitCode, 3, stdout);
    assert.ok(!stdout.includes("retro due"), stdout);
  }
});

void test("preferences.retro.advise_on_land: false prints none on any path", (t) => {
  const fx = setup(t);
  writeFileSync(fx.assets, preferences("advise_on_land: false"));
  approves(fx, TWELVE);
  for (const { flags, merge } of paths(fx))
    for (const call of [flags, merge])
      assert.ok(!samePython(fx, [...TWELVE, fx.clean], call).stdout.includes("retro due"));
});

/** One approval by each engine over a ledger `write` lays out under its name; what Python printed. */
function sameAnswer(fx: Fixture, name: string, write: (path: string) => string[]): string {
  const [python, engine] = [
    (args: string[]) => runPy(args, fx.repo, fx.env),
    (args: string[]) => {
      const answer = landCheckCmd(args, fx.options);
      assert.ok(answer.status === "handled", JSON.stringify(answer));
      return { exitCode: answer.exitCode, stdout: answer.stdout, stderr: answer.stderr };
    },
  ].map((run) => {
    const flags = write(ledger(fx, name, []));
    return run([...fx.args, ...flags]);
  });
  assert.ok(python);
  assert.equal(python.exitCode, 0, python.stdout);
  assert.deepEqual(engine, python);
  return python.stdout;
}
const lines = (rows: readonly Row[]): string => rows.map((r) => `${JSON.stringify(r)}\n`).join("");

void test("the default ledger beside the assets", (t) => {
  const fx = setup(t);
  const stdout = sameAnswer(fx, "ledger.jsonl", (path) => {
    writeFileSync(path, lines([friction("P0"), fx.clean]));
    return [];
  });
  const shown = stdout.split("\n").find((line) => line.startsWith("advisory: retro due")) ?? "";
  assert.ok(shown.includes("(1 new friction row(s), 1 P0); run "), stdout);
  assert.ok(shown.includes(" --assets "), stdout);
});

void test("friction in a closed archive, held by line number", (t) => {
  const fx = setup(t);
  const stdout = sameAnswer(fx, "main.jsonl", (path) => {
    // Dropped telemetry still counts as lines of the archive.
    const usage = { event: "usage", ts: "2026-12-24T10:00:00Z" };
    writeFileSync(`${path}.archive-0000000000000001`, lines([usage, ...TWELVE]));
    writeFileSync(path, lines([usage, filing([2, 3], { issue: "#9" }), friction("P3"), fx.clean]));
    return ["--ledger", path];
  });
  assert.ok(stdout.includes("(11 new friction row(s), 2 P2, 9 P3)"), stdout);
});
