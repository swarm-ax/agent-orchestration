import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { runPlansItem } from "./entry.ts";
import {
  build,
  envOf,
  oracleRun,
  tree,
  NOW,
  plan,
  row,
  runCases,
  type Case,
} from "./item-harness.process.test.ts";

const args = ["p.md", "a", "--dispatch", "review:1", ...NOW];
const active = row("a", "First", "in progress revisión");
const files = { "p.md": plan([active]) };
const receipt = "p.md.dispatch.json";
const request = "launch-" + "3".repeat(32);
const prior = { item: "b", step: "old", state: "pending 🚀𠀀" };
const base = { env: { AO_HOST_ID: "fixture" }, args, files, name: "dispatch" };
await runCases([
  {
    ...base,
    name: "defer --thread",
    args: [
      ...args,
      "--thread",
      "child",
      "--thread-harness",
      "test",
      "--worker-run",
      "r",
      "--selection",
      "s",
      "--observed",
      "o",
      "--state",
      "in progress",
    ],
    defers: true,
  },
  {
    ...base,
    name: "unknown receipt",
    files: { ...files, [receipt]: JSON.stringify({ [request]: { ...prior, extra: 1 } }) },
    defers: true,
  },
  { ...base, name: "dispatch receipt directory", dir: receipt, defers: true },
  {
    ...base,
    name: "remote workspace",
    files: { "p.md": plan([active], ["Repo: org/project"]) },
    defers: true,
  },
  { ...base, name: "missing dispatch item", files: { "p.md": plan([row("b", "Other")]) } },
  {
    ...base,
    name: "paused dispatch",
    files: { "p.md": plan([active], ['<!-- orch:paused {"item a":"wait"} -->']) },
  },
  {
    ...base,
    name: "paused dispatch by ref with qualified cell",
    files: {
      "p.md": plan(
        [active.replace(" | #1 | ", " | org/repo#42 | ")],
        ['<!-- orch:paused {"ref org/repo#42":"wait"} -->'],
      ),
    },
  },
  {
    ...base,
    name: "paused dispatch by ref with inferred repo",
    files: {
      "p.md": plan(
        [active.replace(" | #1 | ", " | [PR](https://github.com/org/repo/pull/42) | ")],
        ['<!-- orch:paused {"ref org/repo#42":"wait"} -->'],
      ),
    },
  },
  {
    ...base,
    name: "paused dispatch by ref strips URL credentials",
    files: {
      "p.md": plan(
        [active.replace(" | #1 | ", " | https://github.com/org/repo/pull/9 | ")],
        ['<!-- orch:paused {"ref https://user:secret@github.com/org/repo/pull/9":"wait"} -->'],
      ),
    },
  },
  {
    ...base,
    name: "paused dispatch item pause wins over ref pause",
    files: {
      "p.md": plan(
        [active.replace(" | #1 | ", " | org/repo#42 | ")],
        ['<!-- orch:paused {"ref org/repo#42":"r","item a":"i"} -->'],
      ),
    },
  },
  {
    ...base,
    name: "paused dispatch plan pause wins over ref pause",
    files: {
      "p.md": plan(
        [active.replace(" | #1 | ", " | org/repo#42 | ")],
        ['<!-- orch:paused {"ref org/repo#42":"r","plan":"p"} -->'],
      ),
    },
  },
  {
    ...base,
    name: "paused dispatch invalid ref URL prints placeholder",
    files: {
      "p.md": plan(
        [active.replace(" | #1 | ", " | https://[bad | ")],
        ['<!-- orch:paused {"ref https://[bad":"wait"} -->'],
      ),
    },
  },
  {
    ...base,
    name: "paused dispatch identical invalid bracketed ref URL prints placeholder",
    files: {
      "p.md": plan(
        [active.replace(" | #1 | ", " | https://row-user@[bad]/x | ")],
        ['<!-- orch:paused {"ref https://row-user@[bad]/x":"wait"} -->'],
      ),
    },
  },
]);

// Request and gate digests include the absolute path. Replay both writers in the same sandbox.
async function compare(c: Case, retry = false) {
  await test(c.name, { timeout: PROCESS_HANG_TIMEOUT_MS }, () => {
    const box = build(c);
    try {
      const run = () => {
        const py = oracleRun(c, box);
        return {
          exitCode: py.status,
          stdout: py.stdout,
          stderr: py.stderr,
          files: snapshot(box.dir),
        };
      };
      const expected = run();
      const again = retry ? run() : undefined;
      for (const dir of [box.work, box.home])
        for (const name of readdirSync(dir))
          if (name !== ".git") rmSync(join(dir, name), { recursive: true, force: true });
      for (const [name, data] of Object.entries(c.files ?? {}))
        writeFileSync(join(box.work, name), data);
      for (const [name, data] of Object.entries(c.home ?? {}))
        writeFileSync(join(box.home, name), data);
      for (const check of again ? [expected, again] : [expected]) {
        const result = guardDefer(["item", ...c.args], () => runPlansItem(c.args, envOf(box, c)));
        assert.deepEqual({ ...result, files: snapshot(box.dir) }, { status: "handled", ...check });
      }
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });
}
await compare(
  {
    ...base,
    name: "reserve then reconcile",
    files: { ...files, [receipt]: JSON.stringify({ [request]: prior }) },
  },
  true,
);
await compare({ ...base, name: "reserve without explicit clock", args: args.slice(0, 4) });
await compare({
  ...base,
  name: "blocked dispatch",
  files: { "p.md": plan([row("a", "First", "blocked")]) },
});
await compare({
  ...base,
  name: "checkout matches target",
  git: "https://github.com/org/project.git",
  files: { "p.md": plan([active], ["Repo: org/project"]) },
});

function snapshot(dir: string) {
  const snap = tree(dir);
  const ledger = snap["home/ledger.jsonl"];
  if (ledger !== undefined)
    snap["home/ledger.jsonl"] = ledger.replaceAll(
      pythonRegex('"idempotency_key":"[a-f0-9]{32}"', "g"),
      '"idempotency_key":"random"',
    );
  return snap;
}

void test("mixed writers issue one reservation for competing steps", async () => {
  const box = build(base);
  const cwd = box.work;
  const env = {
    HOME: box.home,
    PATH: process.env.PATH,
    AO_HOST_ID: "fixture",
    AGENT_ORCHESTRATION_ASSETS: join(box.home, "assets.yaml"),
    _AO_HANDED_OFF: "1",
  };
  const oracle = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
    .pathname;
  const entry = new URL("./entry.ts", import.meta.url).href;
  const script = `import {runPlansItem} from ${JSON.stringify(entry)};
 const cwd=process.cwd();
 const result=runPlansItem(process.argv.slice(1),{cwd,home:process.env.HOME,repoRoot:cwd,assetsPath:process.env.AGENT_ORCHESTRATION_ASSETS,env:process.env});
 if(result.status!=="handled"||result.exitCode!==0)throw new Error(JSON.stringify(result));
 process.stdout.write(result.stdout);`;
  try {
    const results = await Promise.allSettled([
      promisify(execFile)("python3", [oracle, "item", ...args], {
        cwd,
        env,
        timeout: PROCESS_HANG_TIMEOUT_MS,
      }),
      promisify(execFile)(
        process.execPath,
        ["--input-type=module", "-e", script, ...args.map((a) => (a === "review:1" ? "next" : a))],
        { cwd, env, timeout: PROCESS_HANG_TIMEOUT_MS },
      ),
    ]);
    const output = results
      .map((r) => {
        if (r.status === "rejected") throw r.reason;
        return r.value.stdout;
      })
      .join("");
    const keys = Object.keys(JSON.parse(readFileSync(join(cwd, receipt), "utf8")) as object);
    assert.equal(keys.length, 1);
    assert.equal(output.split("request: " + keys[0]).length, 3);
    assert.equal(output.split("action: dispatch with").length, 2);
    assert.equal(output.split("action: reconcile").length, 2);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await compare({
  ...base,
  name: "invalid gate entries are reported before the new request",
  home: { "assets.yaml": "{}\n", "ledger.jsonl.gates.json": '{"invalid":{}}' },
});
await compare({
  ...base,
  name: "reconcile a different pending step",
  files: { ...files, [receipt]: JSON.stringify({ [request]: { ...prior, item: "a" } }) },
});
await compare({
  ...base,
  name: "abandon missing dispatch records guard hold",
  args: [...args, "--abandon-dispatch"],
});

void test("abandon prepared dispatch keeps harness and field order and resolves gate", () => {
  const box = build(base);
  try {
    const abandonArgs = [...args, "--abandon-dispatch"];
    const seedReceipt = () => {
      const path = join(box.work, receipt);
      const [key] = Object.keys(JSON.parse(readFileSync(path, "utf8")) as object);
      assert.ok(key !== undefined);
      writeFileSync(
        path,
        JSON.stringify({
          [key]: { step: "review:1", item: "a", state: "in progress revisión", harness: "t3" },
        }),
      );
    };
    const runPair = () => {
      for (const dir of [box.work, box.home])
        for (const name of readdirSync(dir))
          if (name !== ".git") rmSync(join(dir, name), { recursive: true, force: true });
      for (const [name, data] of Object.entries(files)) writeFileSync(join(box.work, name), data);
      oracleRun({ ...base, args }, box);
      seedReceipt();
      return [
        oracleRun({ ...base, args: abandonArgs }, box),
        oracleRun({ ...base, args: abandonArgs }, box),
      ].map((py) => ({
        exitCode: py.status,
        stdout: py.stdout,
        stderr: py.stderr,
        files: snapshot(box.dir),
      }));
    };
    const [pyFirst, pySecond] = runPair();
    for (const dir of [box.work, box.home])
      for (const name of readdirSync(dir))
        if (name !== ".git") rmSync(join(dir, name), { recursive: true, force: true });
    for (const [name, data] of Object.entries(files)) writeFileSync(join(box.work, name), data);
    runPlansItem(args, envOf(box, base));
    seedReceipt();
    const tsFirst = guardDefer(["item", ...abandonArgs], () =>
      runPlansItem(abandonArgs, envOf(box, base)),
    );
    assert.deepEqual({ ...tsFirst, files: snapshot(box.dir) }, { status: "handled", ...pyFirst });
    const tsSecond = guardDefer(["item", ...abandonArgs], () =>
      runPlansItem(abandonArgs, envOf(box, base)),
    );
    assert.deepEqual({ ...tsSecond, files: snapshot(box.dir) }, { status: "handled", ...pySecond });
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});
await runCases([
  {
    ...base,
    name: "possible overlap needs Python before locking",
    git: "https://github.com/org/project.git",
    files: { "p.md": plan([active, row("b", "Another")], ["Repo: org/project"]) },
    defers: true,
    reason: "overlap",
  },
]);

for (const [name, file, value] of [
  ["invalid gate index", "ledger.jsonl.gates.json", '{"invalid":{}}'],
  ["unusable gate lock", "ledger.jsonl.gates.json.lock.sqlite", "not a database"],
] as const) {
  await compare({
    ...base,
    name: "reconcile prints gate notes before the request for an " + name,
    files: { ...files, [receipt]: JSON.stringify({ [request]: { ...prior, item: "a" } }) },
    home: { "assets.yaml": "{}\n", [file]: value },
  });
}

void test("selection dispatch rejects mismatched observed childThreadId with zero writes", () => {
  const hostShape = new URL("../../slice-router/host-shape/", import.meta.url).pathname;
  const box = build({ ...base, git: "https://github.com/maintainers/orchard.git" });
  try {
    const assetsSrc = readFileSync(
      join(hostShape, "home/.config/agent-orchestration/assets.yaml"),
      "utf8",
    );
    const ledgerSrc = readFileSync(
      join(hostShape, "home/.config/agent-orchestration/ledger.jsonl"),
      "utf8",
    );
    const obs = JSON.parse(readFileSync(join(hostShape, "work/observed.json"), "utf8")) as Record<
      string,
      unknown
    >;
    obs.childThreadId = "t-other";
    writeFileSync(join(box.home, "assets.yaml"), assetsSrc);
    writeFileSync(join(box.home, "ledger.jsonl"), ledgerSrc);
    writeFileSync(join(box.work, "harvest.md"), readFileSync(join(hostShape, "work/harvest.md")));
    writeFileSync(join(box.work, "observed.json"), JSON.stringify(obs));
    const selArgs = [
      "harvest.md",
      "item-7",
      "--dispatch",
      "review",
      "--thread",
      "t-2",
      "--thread-harness",
      "t3",
      "--selection",
      "sel-fixture-1",
      "--observed",
      "observed.json",
    ];
    const c = { ...base, args: selArgs };
    const before = snapshot(box.dir);
    const py = oracleRun(c, box);
    assert.equal(py.status, 1);
    assert.deepEqual(snapshot(box.dir), before);
    const ts = guardDefer(["item", ...selArgs], () => runPlansItem(selArgs, envOf(box, c)));
    assert.deepEqual(
      { ...ts, files: snapshot(box.dir) },
      {
        status: "handled",
        exitCode: py.status,
        stdout: py.stdout,
        stderr: py.stderr,
        files: before,
      },
    );
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

void test("selection dispatch bound to t-other retried with t-2 defers/matches Python with zero writes", () => {
  const hostShape = new URL("../../slice-router/host-shape/", import.meta.url).pathname;
  const box = build({ ...base, git: "https://github.com/maintainers/orchard.git" });
  try {
    const assetsSrc = readFileSync(
      join(hostShape, "home/.config/agent-orchestration/assets.yaml"),
      "utf8",
    );
    const ledgerSrc = readFileSync(
      join(hostShape, "home/.config/agent-orchestration/ledger.jsonl"),
      "utf8",
    );
    const boundRow = JSON.stringify({
      ts: "2026-12-01T10:12:30+00:00",
      event: "select",
      repo: "orchard",
      ref: "item-7",
      run_id: "sel-fixture-1",
      worker_run: "run-child-1",
      worker: "t-other",
      exact_run: true,
      role: "implementer",
      complexity: "standard",
      risk: "low",
      provider: "codex",
      model: "gpt-6-2-sol",
      effort: "low",
      host_id: "0123456789abcdef0123456789abcdef",
      idempotency_key: "bound-fixture-1",
      skill_version: "0.140.0",
    });
    const obs = JSON.parse(readFileSync(join(hostShape, "work/observed.json"), "utf8")) as Record<
      string,
      unknown
    >;
    obs.childThreadId = "t-other";
    writeFileSync(join(box.home, "assets.yaml"), assetsSrc);
    writeFileSync(join(box.home, "ledger.jsonl"), ledgerSrc + boundRow + "\n");
    writeFileSync(join(box.work, "harvest.md"), readFileSync(join(hostShape, "work/harvest.md")));
    writeFileSync(join(box.work, "observed.json"), JSON.stringify(obs));
    const selArgs = [
      "harvest.md",
      "item-7",
      "--dispatch",
      "review",
      "--thread",
      "t-2",
      "--thread-harness",
      "t3",
      "--selection",
      "sel-fixture-1",
      "--observed",
      "observed.json",
    ];
    const c = { ...base, args: selArgs };
    const before = snapshot(box.dir);
    const py = oracleRun(c, box);
    assert.equal(py.status, 1);
    assert.equal(
      py.stdout,
      "action: use the worker and turn already bound to this selection receipt\n",
    );
    assert.deepEqual(snapshot(box.dir), before);
    const ts = guardDefer(["item", ...selArgs], () => runPlansItem(selArgs, envOf(box, c)));
    assert.deepEqual(snapshot(box.dir), before);
    if (ts.status === "handled") {
      assert.equal(ts.exitCode, py.status);
      assert.equal(ts.stdout, py.stdout);
      assert.equal(ts.stderr, py.stderr);
    } else {
      assert.equal(ts.status, "defer");
    }
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

for (const [label, thread, harness] of [
  ["non-UUID codex --thread", "t-2", "codex"],
  ["empty --thread", "", "t3"],
  ["whitespace --thread", "   ", "t3"],
] as const) {
  void test(`selection dispatch rejects ${label} with zero writes before receipt lookup`, () => {
    const hostShape = new URL("../../slice-router/host-shape/", import.meta.url).pathname;
    const box = build({ ...base, git: "https://github.com/maintainers/orchard.git" });
    try {
      const assetsSrc = readFileSync(
        join(hostShape, "home/.config/agent-orchestration/assets.yaml"),
        "utf8",
      );
      const ledgerSrc = readFileSync(
        join(hostShape, "home/.config/agent-orchestration/ledger.jsonl"),
        "utf8",
      );
      const obs = JSON.parse(readFileSync(join(hostShape, "work/observed.json"), "utf8")) as Record<
        string,
        unknown
      >;
      obs.childThreadId = thread;
      writeFileSync(join(box.home, "assets.yaml"), assetsSrc);
      writeFileSync(join(box.home, "ledger.jsonl"), ledgerSrc);
      writeFileSync(join(box.work, "harvest.md"), readFileSync(join(hostShape, "work/harvest.md")));
      writeFileSync(join(box.work, "observed.json"), JSON.stringify(obs));
      const selArgs = [
        "harvest.md",
        "item-7",
        "--dispatch",
        "review",
        "--thread",
        thread,
        "--thread-harness",
        harness,
        "--selection",
        "sel-fixture-1",
        "--observed",
        "observed.json",
      ];
      const c = { ...base, args: selArgs };
      const before = snapshot(box.dir);
      const py = oracleRun(c, box);
      assert.equal(py.status, 1);
      assert.deepEqual(snapshot(box.dir), before);
      const ts = guardDefer(["item", ...selArgs], () => runPlansItem(selArgs, envOf(box, c)));
      assert.deepEqual(
        { ...ts, files: snapshot(box.dir) },
        {
          status: "handled",
          exitCode: py.status,
          stdout: py.stdout,
          stderr: py.stderr,
          files: before,
        },
      );
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });
}

for (const [maxChars, threadLen] of [
  [256, 201],
  [50, 51],
] as const) {
  void test(`selection dispatch defers with zero writes when thread_id_max_chars is ${maxChars} (${threadLen}-char ID)`, () => {
    const hostShape = new URL("../../slice-router/host-shape/", import.meta.url).pathname;
    const box = build({ ...base, git: "https://github.com/maintainers/orchard.git" });
    try {
      const assetsSrc = readFileSync(
        join(hostShape, "home/.config/agent-orchestration/assets.yaml"),
        "utf8",
      ).replace("language: es", `language: es\n    thread_id_max_chars: ${maxChars}`);
      const ledgerSrc = readFileSync(
        join(hostShape, "home/.config/agent-orchestration/ledger.jsonl"),
        "utf8",
      );
      const thread = "t-" + "x".repeat(threadLen - 2);
      const obs = JSON.parse(readFileSync(join(hostShape, "work/observed.json"), "utf8")) as Record<
        string,
        unknown
      >;
      obs.childThreadId = thread;
      writeFileSync(join(box.home, "assets.yaml"), assetsSrc);
      writeFileSync(join(box.home, "ledger.jsonl"), ledgerSrc);
      writeFileSync(join(box.work, "harvest.md"), readFileSync(join(hostShape, "work/harvest.md")));
      writeFileSync(join(box.work, "observed.json"), JSON.stringify(obs));
      const selArgs = [
        "harvest.md",
        "item-7",
        "--dispatch",
        "review",
        "--thread",
        thread,
        "--thread-harness",
        "t3",
        "--selection",
        "sel-fixture-1",
        "--observed",
        "observed.json",
      ];
      const c = { ...base, args: selArgs };
      const before = snapshot(box.dir);
      const ts = guardDefer(["item", ...selArgs], () => runPlansItem(selArgs, envOf(box, c)));
      assert.equal(ts.status, "defer");
      assert.equal(ts.reason, "board.thread_id_max_chars is not the default");
      assert.deepEqual(snapshot(box.dir), before);
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });
}

void compare({
  ...base,
  name: "unmatched item pause with foreign ref on another row",
  files: {
    "p.md": plan(
      [active, row("b", "Other", "pending").replace(" | #1 | ", " | org/repo#42 | ")],
      ['<!-- orch:paused {"item b":"wait"} -->'],
    ),
  },
});

void compare({
  ...base,
  name: "unmatched ref pause with foreign ref on another row",
  files: {
    "p.md": plan(
      [active, row("b", "Other", "pending").replace(" | #1 | ", " | org/repo#42 | ")],
      ['<!-- orch:paused {"ref org/repo#42":"wait"} -->'],
    ),
  },
});

void test("distinct invalid bracketed ref URLs defer cleanly with zero writes while Python dispatches", () => {
  const c: Case = {
    ...base,
    name: "distinct invalid bracketed ref URLs",
    files: {
      "p.md": plan(
        [active.replace(" | #1 | ", " | https://row-user@[bad]/x | ")],
        ['<!-- orch:paused {"ref https://pause-user@[bad]/x":"wait"} -->'],
      ),
    },
  };
  const box = build(c);
  try {
    const before = snapshot(box.dir);
    const native = guardDefer(["item", ...c.args], () => runPlansItem(c.args, envOf(box, c)));
    assert.equal(native.status, "defer");
    assert.equal(native.reason, "dispatch ref needs Python");
    assert.deepEqual(snapshot(box.dir), before);
    const py = oracleRun(c, box);
    assert.equal(py.status, 0, py.stderr);
    assert.match(py.stdout, pythonRegex(String.raw`^request: launch-[0-9a-f]{32}\n`));
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

const recordedKey = "launch-" + "0".repeat(32);
const dispatchStateCases: readonly Case[] = [
  { ...base, name: "dispatch --state without --thread", args: [...args, "--state", "in progress"] },
  {
    ...base,
    name: "dispatch --worker-run with non-in-progress --state",
    args: [
      ...args,
      "--thread",
      "child",
      "--thread-harness",
      "test",
      "--worker-run",
      "r1",
      "--state",
      "done",
    ],
  },
  {
    ...base,
    name: "dispatch --worker-run invalid run id",
    args: [
      ...args,
      "--thread",
      "child",
      "--thread-harness",
      "test",
      "--worker-run",
      "bad run",
      "--state",
      "in progress",
    ],
  },
  {
    ...base,
    name: "dispatch --worker-run missing --thread-harness",
    args: [...args, "--thread", "child", "--worker-run", "r1", "--state", "in progress"],
  },
  {
    ...base,
    name: "dispatch --observed without --selection",
    args: [
      ...args,
      "--thread",
      "child",
      "--thread-harness",
      "test",
      "--observed",
      "o.json",
      "--state",
      "in progress",
    ],
  },
  {
    ...base,
    name: "dispatch --selection without --thread",
    args: [...args, "--selection", "sel-1", "--state", "in progress"],
  },
  {
    ...base,
    name: "dispatch --abandon-dispatch with --state",
    args: [...args, "--abandon-dispatch", "--state", "in progress"],
  },
  {
    ...base,
    name: "dispatch --worker-run without --thread-harness before --abandon-dispatch",
    args: [...args, "--thread", "child", "--worker-run", "r1", "--abandon-dispatch"],
  },
  {
    ...base,
    name: "dispatch --worker-run unprepared receipt",
    args: [
      ...args,
      "--thread",
      "child",
      "--thread-harness",
      "test",
      "--worker-run",
      "r1",
      "--state",
      "in progress",
    ],
  },
];

for (const c of dispatchStateCases) void compare(c);

void test("dispatch --worker-run receipt guards match Python verbatim", () => {
  const step = "review:1";
  const box = build(base);
  try {
    const planPath = join(box.work, "p.md");
    const prep = oracleRun(base, box);
    assert.equal(prep.status, 0, prep.stderr);
    const key =
      pythonRegex(String.raw`^request: (launch-[0-9a-f]{32})`, "m").exec(prep.stdout)?.[1] ??
      recordedKey;
    const receiptPath = planPath + ".dispatch.json";
    const cases: Array<[string, Record<string, unknown>, string[]]> = [
      [
        "abandoned dispatch",
        { [key]: { item: "a", step, state: "in progress revisión", retired: "no child found" } },
        [
          "--thread",
          "child",
          "--thread-harness",
          "test",
          "--worker-run",
          "r1",
          "--state",
          "in progress",
        ],
      ],
      [
        "different recorded thread",
        {
          [key]: {
            item: "a",
            step,
            state: "in progress revisión",
            thread: "other",
            harness: "test",
            run: "r1",
          },
        },
        [
          "--thread",
          "child",
          "--thread-harness",
          "test",
          "--worker-run",
          "r1",
          "--state",
          "in progress",
        ],
      ],
      [
        "different recorded run",
        {
          [key]: {
            item: "a",
            step,
            state: "in progress revisión",
            thread: "child",
            harness: "test",
            run: "r-other",
          },
        },
        [
          "--thread",
          "child",
          "--thread-harness",
          "test",
          "--worker-run",
          "r1",
          "--state",
          "in progress",
        ],
      ],
      [
        "different recorded harness",
        {
          [key]: {
            item: "a",
            step,
            state: "in progress revisión",
            thread: "child",
            harness: "other",
            run: "r1",
          },
        },
        [
          "--thread",
          "child",
          "--thread-harness",
          "test",
          "--worker-run",
          "r1",
          "--state",
          "in progress",
        ],
      ],
    ];
    for (const [label, book, extra] of cases) {
      writeFileSync(receiptPath, JSON.stringify(book));
      const c: Case = { ...base, name: label, args: [...args, ...extra] };
      const py = oracleRun(c, box);
      assert.equal(py.status, 1, `${label}: ${py.stdout} ${py.stderr}`);
      const ts = guardDefer(["item", ...c.args], () => runPlansItem(c.args, envOf(box, c)));
      assert.equal(ts.status, "handled", label);
      assert.equal(ts.exitCode, py.status, label);
      assert.equal(ts.stdout, py.stdout, label);
      assert.equal(ts.stderr, py.stderr, label);
    }
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

void test("dispatch 7-flag shape with --worker-run and --state no longer defers as flag needs argparse", () => {
  const hostShape = new URL("../../slice-router/host-shape/", import.meta.url).pathname;
  const box = build({ ...base, git: "https://github.com/maintainers/orchard.git" });
  try {
    writeFileSync(
      join(box.home, "assets.yaml"),
      readFileSync(join(hostShape, "home/.config/agent-orchestration/assets.yaml"), "utf8"),
    );
    writeFileSync(
      join(box.home, "ledger.jsonl"),
      readFileSync(join(hostShape, "home/.config/agent-orchestration/ledger.jsonl"), "utf8"),
    );
    writeFileSync(join(box.work, "harvest.md"), readFileSync(join(hostShape, "work/harvest.md")));
    writeFileSync(
      join(box.work, "observed.json"),
      readFileSync(join(hostShape, "work/observed.json")),
    );
    const selArgs = [
      "harvest.md",
      "item-7",
      "--dispatch",
      "review",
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
      "--now",
      "2026-12-01T10:15:00+00:00",
    ];
    const c = { ...base, args: selArgs };
    const ts = guardDefer(["item", ...selArgs], () => runPlansItem(selArgs, envOf(box, c)));
    assert.equal(ts.status, "handled");
    const py = oracleRun(c, box);
    assert.equal(ts.exitCode, py.status);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

void compare({
  ...base,
  name: "dispatch repeated --dispatch, --abandon-dispatch, and --now use last values",
  args: [
    "p.md",
    "a",
    "--dispatch",
    "old",
    "--dispatch",
    "review",
    "--abandon-dispatch",
    "--abandon-dispatch",
    "--now",
    "garbage",
    ...NOW,
  ],
});

void test("dispatch repeated --thread still defers because argparse appends it", () => {
  const threadArgs = [
    "p.md",
    "a",
    "--dispatch",
    "review",
    "--thread",
    "t-1",
    "--thread",
    "t-2",
    ...NOW,
  ];
  const c: Case = { ...base, name: "dispatch repeated --thread defers", args: threadArgs };
  const box = build(c);
  try {
    const before = snapshot(box.dir);
    const ts = guardDefer(["item", ...threadArgs], () => runPlansItem(threadArgs, envOf(box, c)));
    assert.equal(ts.status, "defer");
    assert.equal(ts.reason, "repeated flag");
    assert.deepEqual(snapshot(box.dir), before);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});
