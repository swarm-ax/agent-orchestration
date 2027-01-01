import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { runPlansItem } from "./entry.ts";
import { build, envOf, NOW, oracleRun, plan, row, type Case } from "./item-harness.process.test.ts";

const hostShape = new URL("../../slice-router/host-shape/", import.meta.url).pathname;

function snapshot(dir: string, names: readonly string[]): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const name of names) {
    try {
      out[name] = readFileSync(join(dir, name), "utf8");
    } catch {
      out[name] = undefined;
    }
  }
  return out;
}

function normalizeLedgerRow(line: string): Record<string, unknown> {
  const obj = JSON.parse(line) as Record<string, unknown>;
  delete obj.ts;
  delete obj.idempotency_key;
  return obj;
}

const HARVEST_NOW = ["--now", "2026-12-01T12:00:00+00:00"];

function rowWithThread(id: string, title: string, state: string, thread: string): string {
  return `| ${id} | ${title} | ${state} | #1 | no | ${thread} |  |  |  |`;
}

function runHarvestSetup(extraLedgerLine?: string, extraAssets?: string) {
  const base: Case = {
    name: "harvest",
    env: { AO_HOST_ID: "fixture" },
    args: [],
    files: {},
    git: "https://github.com/maintainers/orchard.git",
  };
  const box = build(base);
  let assetsSrc = readFileSync(
    join(hostShape, "home/.config/agent-orchestration/assets.yaml"),
    "utf8",
  );
  if (extraAssets !== undefined && extraAssets !== "") assetsSrc += extraAssets;
  let ledgerSrc = readFileSync(
    join(hostShape, "home/.config/agent-orchestration/ledger.jsonl"),
    "utf8",
  );
  if (extraLedgerLine !== undefined && extraLedgerLine !== "") ledgerSrc += extraLedgerLine + "\n";
  writeFileSync(join(box.home, "assets.yaml"), assetsSrc);
  writeFileSync(join(box.home, "ledger.jsonl"), ledgerSrc);
  writeFileSync(join(box.work, "harvest.md"), readFileSync(join(hostShape, "work/harvest.md")));
  writeFileSync(
    join(box.work, "observed.json"),
    readFileSync(join(hostShape, "work/observed.json")),
  );
  return { base, box };
}

void test("record prepared dispatch without --selection matches Python verbatim and moves key to end", () => {
  const prepArgs = ["p.md", "a", "--dispatch", "review:1", ...NOW];
  const priorKey = "launch-" + "3".repeat(32);
  const prior = { item: "b", step: "old", state: "pending" };
  const initialPlan = plan(
    [row("a", "First", "pending"), row("b", "Other", "pending")],
    ["Owner thread: t-owner"],
  );
  const base: Case = {
    name: "record-no-sel",
    env: { AO_HOST_ID: "fixture" },
    args: prepArgs,
    files: { "p.md": initialPlan, "p.md.dispatch.json": JSON.stringify({ [priorKey]: prior }) },
  };
  const pyBox = build(base);
  const tsBox = build(base);
  try {
    const pyPrep = oracleRun(base, pyBox);
    assert.equal(pyPrep.status, 0, pyPrep.stderr);
    const tsPrep = oracleRun(base, tsBox);
    assert.equal(tsPrep.status, 0, tsPrep.stderr);
    const pyKey = pythonRegex(String.raw`^request: (launch-[0-9a-f]{32})`, "m").exec(
      pyPrep.stdout,
    )?.[1];
    const tsKey = pythonRegex(String.raw`^request: (launch-[0-9a-f]{32})`, "m").exec(
      tsPrep.stdout,
    )?.[1];
    assert.ok(pyKey !== undefined && tsKey !== undefined);

    const recArgs = [
      ...prepArgs,
      "--thread",
      "child-1",
      "--thread-harness",
      "t3",
      "--worker-run",
      "run-1",
      "--state",
      "in progress",
    ];
    const recCase: Case = { ...base, args: recArgs };
    const py = oracleRun(recCase, pyBox);
    const ts = guardDefer(["item", ...recArgs], () => runPlansItem(recArgs, envOf(tsBox, recCase)));
    assert.equal(ts.status, "handled");
    assert.equal(ts.exitCode, py.status);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);
    assert.ok(ts.stdout.includes("dispatch-check: unverified (selection missing)"));
    assert.ok(ts.stdout.includes("action: none; dispatch recorded"));
    assert.equal(
      readFileSync(join(tsBox.work, "p.md"), "utf8"),
      readFileSync(join(pyBox.work, "p.md"), "utf8"),
    );
    const tsReceipt = readFileSync(join(tsBox.work, "p.md.dispatch.json"), "utf8");
    const pyReceipt = readFileSync(join(pyBox.work, "p.md.dispatch.json"), "utf8");
    assert.equal(tsReceipt.replaceAll(tsKey, "<KEY>"), pyReceipt.replaceAll(pyKey, "<KEY>"));
    assert.deepEqual(Object.keys(JSON.parse(tsReceipt) as Record<string, unknown>), [
      priorKey,
      tsKey,
    ]);

    // Idempotent replay
    const pyReplay = oracleRun(recCase, pyBox);
    const tsReplay = guardDefer(["item", ...recArgs], () =>
      runPlansItem(recArgs, envOf(tsBox, recCase)),
    );
    assert.equal(tsReplay.status, "handled");
    assert.equal(tsReplay.exitCode, pyReplay.status);
    assert.equal(tsReplay.stdout, pyReplay.stdout);
    assert.equal(tsReplay.stderr, pyReplay.stderr);
    assert.ok(tsReplay.stdout.includes("action: none; dispatch already recorded"));
  } finally {
    rmSync(pyBox.dir, { recursive: true, force: true });
    rmSync(tsBox.dir, { recursive: true, force: true });
  }
});

void test("record prepared dispatch registers run when receipt has thread but no run", () => {
  const prepArgs = ["p.md", "a", "--dispatch", "review:1", ...NOW];
  const initialPlan = plan(
    [rowWithThread("a", "First", "in progress", "child-1")],
    ["Owner thread: t-owner"],
  );
  const base: Case = {
    name: "register-run",
    env: { AO_HOST_ID: "fixture" },
    args: prepArgs,
    files: { "p.md": initialPlan },
  };
  const pyBox = build(base);
  const tsBox = build(base);
  try {
    const pyPrep = oracleRun(base, pyBox);
    assert.equal(pyPrep.status, 0, pyPrep.stderr);
    const tsPrep = oracleRun(base, tsBox);
    assert.equal(tsPrep.status, 0, tsPrep.stderr);
    const pyKey = pythonRegex(String.raw`^request: (launch-[0-9a-f]{32})`, "m").exec(
      pyPrep.stdout,
    )?.[1];
    const tsKey = pythonRegex(String.raw`^request: (launch-[0-9a-f]{32})`, "m").exec(
      tsPrep.stdout,
    )?.[1];
    assert.ok(pyKey !== undefined && tsKey !== undefined);
    writeFileSync(
      join(pyBox.work, "p.md.dispatch.json"),
      JSON.stringify({
        [pyKey]: { item: "a", step: "review:1", state: "in progress", thread: "child-1" },
      }),
    );
    writeFileSync(
      join(tsBox.work, "p.md.dispatch.json"),
      JSON.stringify({
        [tsKey]: { item: "a", step: "review:1", state: "in progress", thread: "child-1" },
      }),
    );
    const recArgs = [
      ...prepArgs,
      "--thread",
      "child-1",
      "--thread-harness",
      "t3",
      "--worker-run",
      "run-9",
    ];
    const recCase: Case = { ...base, args: recArgs };
    const py = oracleRun(recCase, pyBox);
    const ts = guardDefer(["item", ...recArgs], () => runPlansItem(recArgs, envOf(tsBox, recCase)));
    assert.equal(ts.status, "handled");
    assert.equal(ts.exitCode, py.status);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);
    assert.equal(
      readFileSync(join(tsBox.work, "p.md.dispatch.json"), "utf8").replaceAll(tsKey, "<KEY>"),
      readFileSync(join(pyBox.work, "p.md.dispatch.json"), "utf8").replaceAll(pyKey, "<KEY>"),
    );
  } finally {
    rmSync(pyBox.dir, { recursive: true, force: true });
    rmSync(tsBox.dir, { recursive: true, force: true });
  }
});

void test("record prepared dispatch with unassigned recorded thread matches Python refusal", () => {
  const prepArgs = ["p.md", "a", "--dispatch", "review:1", ...NOW];
  const initialPlan = plan(
    [rowWithThread("a", "First", "in progress", "")],
    ["Owner thread: t-owner"],
  );
  const base: Case = {
    name: "unassigned-thread",
    env: { AO_HOST_ID: "fixture" },
    args: prepArgs,
    files: { "p.md": initialPlan },
  };
  const box = build(base);
  try {
    const prep = oracleRun(base, box);
    assert.equal(prep.status, 0, prep.stderr);
    const key = pythonRegex(String.raw`^request: (launch-[0-9a-f]{32})`, "m").exec(
      prep.stdout,
    )?.[1];
    assert.ok(key !== undefined);
    writeFileSync(
      join(box.work, "p.md.dispatch.json"),
      JSON.stringify({
        [key]: { item: "a", step: "review:1", state: "in progress", thread: "child-1" },
      }),
    );
    const recArgs = [
      ...prepArgs,
      "--thread",
      "child-1",
      "--thread-harness",
      "t3",
      "--worker-run",
      "run-9",
    ];
    const recCase: Case = { ...base, args: recArgs };
    const before = snapshot(box.work, ["p.md", "p.md.dispatch.json"]);
    const py = oracleRun(recCase, box);
    const ts = guardDefer(["item", ...recArgs], () => runPlansItem(recArgs, envOf(box, recCase)));
    assert.equal(ts.status, "handled");
    assert.equal(ts.exitCode, 1);
    assert.equal(ts.exitCode, py.status);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);
    assert.deepEqual(snapshot(box.work, ["p.md", "p.md.dispatch.json"]), before);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

void test("record prepared dispatch with --selection and --observed binds ledger and matches Python", () => {
  const pySetup = runHarvestSetup();
  const tsSetup = runHarvestSetup();
  try {
    const prepArgs = ["harvest.md", "item-7", "--dispatch", "review", ...HARVEST_NOW];
    const pyPrep = oracleRun({ ...pySetup.base, args: prepArgs }, pySetup.box);
    assert.equal(pyPrep.status, 0, pyPrep.stderr);
    const tsPrep = oracleRun({ ...tsSetup.base, args: prepArgs }, tsSetup.box);
    assert.equal(tsPrep.status, 0, tsPrep.stderr);
    const pyKey = pythonRegex(String.raw`^request: (launch-[0-9a-f]{32})`, "m").exec(
      pyPrep.stdout,
    )?.[1];
    const tsKey = pythonRegex(String.raw`^request: (launch-[0-9a-f]{32})`, "m").exec(
      tsPrep.stdout,
    )?.[1];
    assert.ok(pyKey !== undefined && tsKey !== undefined);

    const recArgs = [
      ...prepArgs,
      "--thread",
      "t-2",
      "--thread-harness",
      "t3",
      "--worker-run",
      "run-child-1",
      "--selection",
      "sel-fixture-1",
      "--observed",
      "observed.json",
      "--state",
      "in progress",
    ];
    const pyCase: Case = { ...pySetup.base, args: recArgs };
    const tsCase: Case = { ...tsSetup.base, args: recArgs };
    const py = oracleRun(pyCase, pySetup.box);
    assert.equal(py.status, 0, `${py.stdout}\n${py.stderr}`);
    const ts = guardDefer(["item", ...recArgs], () =>
      runPlansItem(recArgs, envOf(tsSetup.box, tsCase)),
    );
    assert.equal(ts.status, "handled", ts.status === "defer" ? ts.reason : "");
    assert.equal(ts.exitCode, py.status);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);
    assert.equal(
      readFileSync(join(tsSetup.box.work, "harvest.md"), "utf8"),
      readFileSync(join(pySetup.box.work, "harvest.md"), "utf8"),
    );
    assert.equal(
      readFileSync(join(tsSetup.box.work, "harvest.md.dispatch.json"), "utf8").replaceAll(
        tsKey,
        "<KEY>",
      ),
      readFileSync(join(pySetup.box.work, "harvest.md.dispatch.json"), "utf8").replaceAll(
        pyKey,
        "<KEY>",
      ),
    );

    const pyLines = readFileSync(join(pySetup.box.home, "ledger.jsonl"), "utf8").trim().split("\n");
    const tsLines = readFileSync(join(tsSetup.box.home, "ledger.jsonl"), "utf8").trim().split("\n");
    assert.equal(tsLines.length, pyLines.length);
    assert.deepEqual(
      tsLines.slice(-2).map((l) => normalizeLedgerRow(l.replaceAll(tsKey, "<KEY>"))),
      pyLines.slice(-2).map((l) => normalizeLedgerRow(l.replaceAll(pyKey, "<KEY>"))),
    );

    // Idempotent replay with --selection matches Python verbatim (answered natively since #2782)
    const pyBeforeReplay = snapshot(pySetup.box.work, ["harvest.md", "harvest.md.dispatch.json"]);
    const pyLedgerBeforeReplay = readFileSync(join(pySetup.box.home, "ledger.jsonl"), "utf8");
    const tsBeforeReplay = snapshot(tsSetup.box.work, ["harvest.md", "harvest.md.dispatch.json"]);
    const tsLedgerBeforeReplay = readFileSync(join(tsSetup.box.home, "ledger.jsonl"), "utf8");
    const pyReplay = oracleRun(pyCase, pySetup.box);
    const tsReplay = guardDefer(["item", ...recArgs], () =>
      runPlansItem(recArgs, envOf(tsSetup.box, tsCase)),
    );
    assert.equal(tsReplay.status, "handled", tsReplay.status === "defer" ? tsReplay.reason : "");
    assert.equal(tsReplay.exitCode, pyReplay.status);
    assert.equal(tsReplay.stdout, pyReplay.stdout);
    assert.equal(tsReplay.stderr, pyReplay.stderr);
    assert.deepEqual(
      snapshot(tsSetup.box.work, ["harvest.md", "harvest.md.dispatch.json"]),
      tsBeforeReplay,
    );
    assert.deepEqual(
      snapshot(pySetup.box.work, ["harvest.md", "harvest.md.dispatch.json"]),
      pyBeforeReplay,
    );
    assert.equal(
      readFileSync(join(tsSetup.box.home, "ledger.jsonl"), "utf8"),
      tsLedgerBeforeReplay,
    );
    assert.equal(
      readFileSync(join(pySetup.box.home, "ledger.jsonl"), "utf8"),
      pyLedgerBeforeReplay,
    );
    assert.equal(
      readFileSync(join(tsSetup.box.work, "harvest.md"), "utf8"),
      readFileSync(join(pySetup.box.work, "harvest.md"), "utf8"),
    );
    assert.equal(
      readFileSync(join(tsSetup.box.work, "harvest.md.dispatch.json"), "utf8").replaceAll(
        tsKey,
        "<KEY>",
      ),
      readFileSync(join(pySetup.box.work, "harvest.md.dispatch.json"), "utf8").replaceAll(
        pyKey,
        "<KEY>",
      ),
    );

    // An item replay under an unusable write lock answers as orch.py does.
    for (const box of [pySetup.box, tsSetup.box])
      writeFileSync(
        join(box.home, "ledger.jsonl.write.lock.sqlite"),
        "not a database ".repeat(100),
        {
          mode: 0o600,
        },
      );
    const pyLocked = oracleRun(pyCase, pySetup.box);
    const tsLocked = guardDefer(["item", ...recArgs], () =>
      runPlansItem(recArgs, envOf(tsSetup.box, tsCase)),
    );
    assert.equal(tsLocked.status, "handled", JSON.stringify({ tsLocked, py: pyLocked.stdout }));
    assert.equal(tsLocked.exitCode, pyLocked.status);
    // Python adds a gate telemetry note that no native bind failure prints.
    const note =
      "note: gate telemetry could not be recorded; restore the local ledger and gate index\n";
    assert.equal(note + tsLocked.stdout, pyLocked.stdout);
    assert.equal(tsLocked.stderr, pyLocked.stderr);
    for (const box of [pySetup.box, tsSetup.box])
      rmSync(join(box.home, "ledger.jsonl.write.lock.sqlite"));

    // Reusing a selection already bound to t-2 for a different --thread t-9 must defer with zero writes
    const prep2Args = ["harvest.md", "item-7", "--dispatch", "review-2", ...HARVEST_NOW];
    assert.equal(oracleRun({ ...tsCase, args: prep2Args }, tsSetup.box).status, 0);
    const wrongWorkerArgs = [
      ...prep2Args,
      "--thread",
      "t-9",
      "--thread-harness",
      "t3",
      "--worker-run",
      "run-child-1",
      "--selection",
      "sel-fixture-1",
      "--observed",
      "observed.json",
      "--state",
      "in progress",
    ];
    const wrongBefore = snapshot(tsSetup.box.work, ["harvest.md", "harvest.md.dispatch.json"]);
    const wrongLedgerBefore = readFileSync(join(tsSetup.box.home, "ledger.jsonl"), "utf8");
    const wrongTs = guardDefer(["item", ...wrongWorkerArgs], () =>
      runPlansItem(wrongWorkerArgs, envOf(tsSetup.box, { ...tsCase, args: wrongWorkerArgs })),
    );
    assert.equal(wrongTs.status, "defer");
    assert.deepEqual(
      snapshot(tsSetup.box.work, ["harvest.md", "harvest.md.dispatch.json"]),
      wrongBefore,
    );
    assert.equal(readFileSync(join(tsSetup.box.home, "ledger.jsonl"), "utf8"), wrongLedgerBefore);
  } finally {
    rmSync(pySetup.box.dir, { recursive: true, force: true });
    rmSync(tsSetup.box.dir, { recursive: true, force: true });
  }
});

void test("record prepared dispatch with retro reservation defers with zero writes", () => {
  const retroLine = JSON.stringify({
    ts: "2026-12-01T10:12:00+00:00",
    event: "dispatch",
    repo: "orchard",
    ref: "item-7",
    reservation_state: "reserved",
    expires_at: "2026-12-02T10:12:00+00:00",
  });
  const setup = runHarvestSetup(retroLine);
  try {
    const prepArgs = ["harvest.md", "item-7", "--dispatch", "review", ...HARVEST_NOW];
    const prep = oracleRun({ ...setup.base, args: prepArgs }, setup.box);
    assert.equal(prep.status, 0, prep.stderr);
    const recArgs = [
      ...prepArgs,
      "--thread",
      "t-2",
      "--thread-harness",
      "t3",
      "--worker-run",
      "run-child-1",
      "--selection",
      "sel-fixture-1",
      "--observed",
      "observed.json",
      "--state",
      "in progress",
    ];
    const recCase: Case = { ...setup.base, args: recArgs };
    const before = snapshot(setup.box.work, ["harvest.md", "harvest.md.dispatch.json"]);
    const ledgerBefore = readFileSync(join(setup.box.home, "ledger.jsonl"), "utf8");
    const ts = guardDefer(["item", ...recArgs], () =>
      runPlansItem(recArgs, envOf(setup.box, recCase)),
    );
    assert.equal(ts.status, "defer");
    assert.equal(ts.reason, "retro dispatch reservation needs Python");
    assert.deepEqual(snapshot(setup.box.work, ["harvest.md", "harvest.md.dispatch.json"]), before);
    assert.equal(readFileSync(join(setup.box.home, "ledger.jsonl"), "utf8"), ledgerBefore);
  } finally {
    rmSync(setup.box.dir, { recursive: true, force: true });
  }
});

void test("record prepared dispatch without Owner thread defers with zero writes", () => {
  const prepArgs = ["p.md", "a", "--dispatch", "review:1", ...NOW];
  const initialPlan = plan([row("a", "First", "pending")], []);
  const base: Case = {
    name: "no-owner",
    env: { AO_HOST_ID: "fixture" },
    args: prepArgs,
    files: { "p.md": initialPlan },
  };
  const box = build(base);
  try {
    const prep = oracleRun(base, box);
    assert.equal(prep.status, 0, prep.stderr);
    const recArgs = [
      ...prepArgs,
      "--thread",
      "child-1",
      "--thread-harness",
      "t3",
      "--worker-run",
      "run-1",
    ];
    const recCase: Case = { ...base, args: recArgs };
    const before = snapshot(box.work, ["p.md", "p.md.dispatch.json"]);
    const ts = guardDefer(["item", ...recArgs], () => runPlansItem(recArgs, envOf(box, recCase)));
    assert.equal(ts.status, "defer");
    assert.equal(ts.reason, "item mode");
    assert.deepEqual(snapshot(box.work, ["p.md", "p.md.dispatch.json"]), before);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

void test("record prepared dispatch with dispatch.verify=off omits unverified line", () => {
  const prepArgs = ["p.md", "a", "--dispatch", "review:1", ...NOW];
  const base: Case = {
    name: "verify-off",
    env: { AO_HOST_ID: "fixture" },
    args: prepArgs,
    files: { "p.md": plan([row("a", "First", "pending")], ["Owner thread: t-owner"]) },
    home: { "assets.yaml": "version: 1\npreferences:\n  dispatch:\n    verify: off\n" },
  };
  const pyBox = build(base);
  const tsBox = build(base);
  try {
    assert.equal(oracleRun(base, pyBox).status, 0);
    assert.equal(oracleRun(base, tsBox).status, 0);
    const recArgs = [
      ...prepArgs,
      "--thread",
      "child-1",
      "--thread-harness",
      "t3",
      "--worker-run",
      "run-1",
      "--state",
      "in progress",
    ];
    const recCase: Case = { ...base, args: recArgs };
    const py = oracleRun(recCase, pyBox);
    const ts = guardDefer(["item", ...recArgs], () => runPlansItem(recArgs, envOf(tsBox, recCase)));
    assert.equal(ts.status, "handled");
    assert.equal(ts.exitCode, py.status);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);
    assert.ok(!ts.stdout.includes("dispatch-check:"));
  } finally {
    rmSync(pyBox.dir, { recursive: true, force: true });
    rmSync(tsBox.dir, { recursive: true, force: true });
  }
});

void test("G1: record prepared dispatch with --selection and 0555 plan dir returns rc 1 without deferring", () => {
  const setup = runHarvestSetup();
  try {
    const prepArgs = ["harvest.md", "item-7", "--dispatch", "review", ...HARVEST_NOW];
    const prep = oracleRun({ ...setup.base, args: prepArgs }, setup.box);
    assert.equal(prep.status, 0, prep.stderr);
    const recArgs = [
      ...prepArgs,
      "--thread",
      "t-2",
      "--thread-harness",
      "t3",
      "--worker-run",
      "run-child-1",
      "--selection",
      "sel-fixture-1",
      "--observed",
      "observed.json",
      "--state",
      "in progress",
    ];
    const recCase: Case = { ...setup.base, args: recArgs };
    const ledgerBefore = readFileSync(join(setup.box.home, "ledger.jsonl"), "utf8");
    chmodSync(setup.box.work, 0o555);
    const ts = runPlansItem(recArgs, envOf(setup.box, recCase));
    chmodSync(setup.box.work, 0o755);
    const ledgerAfter = readFileSync(join(setup.box.home, "ledger.jsonl"), "utf8");
    const added = ledgerAfter.slice(ledgerBefore.length).trim().split("\n").filter(Boolean);
    assert.ok(
      added.some((line) => {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        return parsed.event === "select" && parsed.run_id === "sel-fixture-1";
      }),
      "expected select ledger row to be written before plan write failure",
    );
    // When running as root (or container with CAP_DAC_OVERRIDE), chmod 0555 still allows writes.
    if (ts.status === "handled" && ts.exitCode === 1) {
      assert.equal(
        ts.stdout,
        "action: use a readable plan file and grant write access for item updates\n",
      );
    } else {
      assert.equal(ts.status, "handled");
      assert.equal(ts.exitCode, 0);
    }
  } finally {
    try {
      chmodSync(setup.box.work, 0o755);
    } catch {
      // ignore
    }
    rmSync(setup.box.dir, { recursive: true, force: true });
  }
});

void test("record prepared dispatch closes prior dispatch-reconcile hold in gates.json", () => {
  const prepArgs = ["p.md", "a", "--dispatch", "review:1", ...NOW];
  const base: Case = {
    name: "gate-closure",
    env: { AO_HOST_ID: "fixture" },
    args: prepArgs,
    files: { "p.md": plan([row("a", "First", "pending")], ["Owner thread: t-owner"]) },
  };
  const pyBox = build(base);
  const tsBox = build(base);
  try {
    // First dispatch reserves; second dispatch triggers a dispatch-reconcile hold in gates.json.
    assert.equal(oracleRun(base, pyBox).status, 0);
    assert.equal(oracleRun(base, pyBox).status, 0);
    assert.equal(oracleRun(base, tsBox).status, 0);
    assert.equal(oracleRun(base, tsBox).status, 0);
    const pyGates = join(pyBox.home, "ledger.jsonl.gates.json");
    const tsGates = join(tsBox.home, "ledger.jsonl.gates.json");
    assert.ok(existsSync(pyGates), "expected Python reconcile to create gates.json");
    assert.ok(existsSync(tsGates), "expected TS setup reconcile to create gates.json");

    const recArgs = [
      ...prepArgs,
      "--thread",
      "child-1",
      "--thread-harness",
      "t3",
      "--worker-run",
      "run-1",
      "--state",
      "in progress",
    ];
    const recCase: Case = { ...base, args: recArgs };
    const py = oracleRun(recCase, pyBox);
    const ts = guardDefer(["item", ...recArgs], () => runPlansItem(recArgs, envOf(tsBox, recCase)));
    assert.equal(ts.status, "handled");
    assert.equal(ts.exitCode, py.status);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);

    const pyIndex = existsSync(pyGates)
      ? (JSON.parse(readFileSync(pyGates, "utf8")) as Record<string, unknown>)
      : {};
    const tsIndex = existsSync(tsGates)
      ? (JSON.parse(readFileSync(tsGates, "utf8")) as Record<string, unknown>)
      : {};
    assert.equal(existsSync(tsGates), existsSync(pyGates));
    const pyHolds = Object.values(pyIndex).filter(
      (v) =>
        typeof v === "object" &&
        v !== null &&
        (v as Record<string, unknown>).reason === "dispatch-reconcile",
    );
    const tsHolds = Object.values(tsIndex).filter(
      (v) =>
        typeof v === "object" &&
        v !== null &&
        (v as Record<string, unknown>).reason === "dispatch-reconcile",
    );
    assert.equal(tsHolds.length, pyHolds.length);

    const pyLedger = readFileSync(join(pyBox.home, "ledger.jsonl"), "utf8");
    const tsLedger = readFileSync(join(tsBox.home, "ledger.jsonl"), "utf8");
    assert.equal(tsLedger.includes('"resolved-changed"'), pyLedger.includes('"resolved-changed"'));
  } finally {
    rmSync(pyBox.dir, { recursive: true, force: true });
    rmSync(tsBox.dir, { recursive: true, force: true });
  }
});

for (const ownerCell of ["", "yes"]) {
  void test(`record prepared dispatch with owner=${JSON.stringify(ownerCell)} leaves state unchanged`, () => {
    const prepArgs = ["p.md", "a", "--dispatch", "review:1", ...NOW];
    const base: Case = {
      name: `owner-${ownerCell || "empty"}`,
      env: { AO_HOST_ID: "fixture" },
      args: prepArgs,
      files: {
        "p.md": plan([row("a", "First", "pending", "no")], ["Owner thread: t-owner"]),
      },
    };
    const pyBox = build(base);
    const tsBox = build(base);
    try {
      assert.equal(oracleRun(base, pyBox).status, 0);
      assert.equal(oracleRun(base, tsBox).status, 0);
      const updated = plan([row("a", "First", "pending", ownerCell)], ["Owner thread: t-owner"]);
      writeFileSync(join(pyBox.work, "p.md"), updated);
      writeFileSync(join(tsBox.work, "p.md"), updated);
      const recArgs = [
        ...prepArgs,
        "--thread",
        "child-1",
        "--thread-harness",
        "t3",
        "--worker-run",
        "run-1",
        "--state",
        "in progress",
      ];
      const recCase: Case = { ...base, args: recArgs };
      const py = oracleRun(recCase, pyBox);
      const ts = guardDefer(["item", ...recArgs], () =>
        runPlansItem(recArgs, envOf(tsBox, recCase)),
      );
      assert.equal(ts.status, "handled");
      assert.equal(ts.exitCode, py.status);
      assert.equal(ts.stdout, py.stdout);
      assert.equal(ts.stderr, py.stderr);
      const tsPlan = readFileSync(join(tsBox.work, "p.md"), "utf8");
      const pyPlan = readFileSync(join(pyBox.work, "p.md"), "utf8");
      assert.equal(tsPlan, pyPlan);
      assert.ok(tsPlan.includes("| a | First | pending |"));
    } finally {
      rmSync(pyBox.dir, { recursive: true, force: true });
      rmSync(tsBox.dir, { recursive: true, force: true });
    }
  });
}
