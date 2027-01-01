import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { comparable } from "../../../tooling/test-fixtures/lock-files.fixture.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { runPlansPause, runPlansReopen, runPlansResume, type PlansEnv } from "./entry.ts";

// What `plan close` must do around the caller's environment: it decides from `env.env` alone, and
// anything it cannot decide (an evidence store on PATH) hands over before a
// file or lock is created. A failure after the plan was replaced is a loud exit 1, never a defer.
const python = dirname(execFileSync("which", ["python3"], { encoding: "utf8" }).trim());
const PATH = `${python}:/bin`;
const ROW = "| a | First | pending | #1 | yes: pick | t-2 | note |  |  |";
const PLAN = [
  "# Plan",
  "",
  "## Current state",
  "Owner thread: t-1",
  "",
  "| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |",
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ROW,
  "",
].join("\n");
const MARK = pythonRegex(String.raw`<!-- orch:closed (\S+) -->`);
const STAMP = pythonRegex(String.raw`^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00\Z`);
const ARGS = ["close", "p.md", "--note", "done", "--now", "2026-02-03T04:05:06Z"];

type Box = { dir: string; home: string; work: string };
function build(files: Record<string, string> = { "p.md": PLAN }): Box {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "plans-env-")));
  const [home, work] = [join(dir, "home"), join(dir, "work")];
  mkdirSync(home);
  mkdirSync(work);
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(work, name)), { recursive: true });
    writeFileSync(join(work, name), body);
  }
  return { dir, home, work };
}
function release(dir: string): void {
  for (const name of [...readdirSync(dir, { recursive: true }).map(String), ""]) {
    try {
      chmodSync(join(dir, name), 0o755);
    } catch {
      // Links and special files cannot change mode; removal below decides.
    }
  }
  rmSync(dir, { recursive: true, force: true });
}
function tree(dir: string): Record<string, string> {
  const taken: Record<string, string> = {};
  for (const name of readdirSync(dir, { recursive: true }).map(String).sort()) {
    const info = lstatSync(join(dir, name));
    if (info.isSymbolicLink()) taken[name] = `link ${readlinkSync(join(dir, name))}`;
    else if (info.isFile())
      taken[name] =
        `file ${(info.mode & 0o7777).toString(8)} ${comparable(name, readFileSync(join(dir, name)).toString("latin1"))}`;
    else taken[name] = `other ${(info.mode & 0o7777).toString(8)}`;
  }
  return taken;
}
const envOf = (box: Box, path: string | undefined): PlansEnv => ({
  cwd: box.work,
  assetsPath: join(box.home, "assets.yaml"),
  home: box.home,
  repoRoot: box.work,
  env: { PATH: path },
});
const openFds = (): number => readdirSync("/proc/self/fd").length;
const withBox = (files: Record<string, string>, run: (box: Box) => void) => () => {
  const box = build(files);
  try {
    run(box);
  } finally {
    release(box.dir);
  }
};
const stub = (path: string, ran: string): void =>
  writeFileSync(path, `#!/bin/sh\ntouch ${ran}\n`, { mode: 0o755 });

// The lock is SQLite in this process: no python3 is needed and a stub never runs.
await test("plan close locks without python3", { timeout: PROCESS_HANG_TIMEOUT_MS }, () => {
  for (const path of ["/nonexistent", "stub"]) {
    const box = build();
    try {
      const tools = join(box.dir, "stub");
      mkdirSync(tools);
      stub(join(tools, "python3"), join(box.dir, "ran"));
      const fds = openFds();
      const result = runPlansReopen(ARGS, envOf(box, path === "stub" ? tools : path));
      assert.equal(result.status, "handled", `${path}: ${JSON.stringify(result)}`);
      assert.equal(result.exitCode, 0, result.stdout);
      assert.equal(openFds(), fds);
      assert.ok(!existsSync(join(box.dir, "ran")), "the stub never ran");
    } finally {
      release(box.dir);
    }
  }
});

// An executable evidence store on PATH would receive the closed plan: the port never decides that.
// Non-executable entries cannot be launched by `shutil.which`, so they run natively.
await test(
  "swarmready on PATH as an executable defers",
  { timeout: PROCESS_HANG_TIMEOUT_MS },
  withBox({ "p.md": PLAN }, (box) => {
    const tools = join(box.dir, "tools");
    mkdirSync(tools);
    stub(join(tools, "swarmready"), join(box.dir, "ran"));
    const before = [tree(box.home), tree(box.work)];
    const result = runPlansReopen(ARGS, envOf(box, `${tools}:${PATH}`));
    assert.equal(result.status, "defer", JSON.stringify(result));
    assert.deepEqual([tree(box.home), tree(box.work)], before);
    assert.ok(!existsSync(join(box.dir, "ran")), "the store never ran");
  }),
);
for (const [what, make] of [
  ["a plain file", (file: string) => writeFileSync(file, "x")],
  ["a directory", (file: string) => mkdirSync(file)],
  ["a dangling link", (file: string) => symlinkSync("nowhere", file)],
] as const)
  await test(
    `swarmready on PATH as ${what} handles natively`,
    { timeout: PROCESS_HANG_TIMEOUT_MS },
    withBox({ "p.md": PLAN }, (box) => {
      const tools = join(box.dir, "tools");
      mkdirSync(tools);
      make(join(tools, "swarmready"));
      const result = runPlansReopen(ARGS, envOf(box, `${tools}:${PATH}`));
      assert.equal(result.status, "handled", JSON.stringify(result));
      assert.equal(result.exitCode, 0, result.stdout);
      assert.equal(result.stderr, "");
      assert.ok(!existsSync(join(box.dir, "ran")), "the store never ran");
    }),
  );

// A relative or empty PATH entry reads from cwd, which the port cannot check for the oracle: a
// store under cwd must send the command to Python.
await test(
  "a missing PATH or a relative or empty entry defers",
  { timeout: PROCESS_HANG_TIMEOUT_MS },
  withBox({ "p.md": PLAN }, (box) => {
    mkdirSync(join(box.work, "bin"));
    stub(join(box.work, "bin", "swarmready"), join(box.dir, "ran"));
    stub(join(box.work, "swarmready"), join(box.dir, "ran"));
    for (const path of [
      undefined,
      "bin",
      `bin:${PATH}`,
      `:${PATH}`,
      `.:${PATH}`,
      `${PATH}:bin`,
      `${PATH}:`,
    ]) {
      const before = [tree(box.home), tree(box.work)];
      const result = runPlansReopen(ARGS, envOf(box, path));
      assert.equal(result.status, "defer", `${String(path)}: ${JSON.stringify(result)}`);
      assert.deepEqual([tree(box.home), tree(box.work)], before, String(path));
      assert.ok(!existsSync(join(box.dir, "ran")), "the store in cwd never ran");
    }
    // Python's shutil.which treats empty PATH ("") as no search path, not cwd.
    const empty = runPlansReopen(ARGS, envOf(box, ""));
    assert.equal(empty.status, "handled", JSON.stringify(empty));
    assert.equal(empty.exitCode, 0, empty.stderr);
    assert.ok(!existsSync(join(box.dir, "ran")), "the store in cwd never ran");
  }),
);

await test(
  "the caller's PATH decides, never the process's",
  { timeout: PROCESS_HANG_TIMEOUT_MS },
  withBox({ "p.md": PLAN }, (box) => {
    const tools = join(box.dir, "tools");
    mkdirSync(tools);
    stub(join(tools, "swarmready"), join(box.dir, "ran"));
    const own = process.env.PATH;
    process.env.PATH = `${tools}:${own ?? ""}`;
    try {
      assert.equal(runPlansReopen(ARGS, envOf(box, PATH)).status, "handled");
    } finally {
      process.env.PATH = own;
    }
    assert.ok(!existsSync(join(box.dir, "ran")));
  }),
);

// The plan is replaced but the directory cannot be synced (no read access): Python would not redo
// an edit that landed, so the port answers exit 1 and leaves the new plan, never a defer.
await test(
  "a failure after the plan was replaced is a loud exit 1",
  { timeout: PROCESS_HANG_TIMEOUT_MS },
  withBox({ "p.md": PLAN }, (box) => {
    chmodSync(box.work, 0o300);
    const fds = openFds();
    try {
      const result = runPlansReopen(ARGS, envOf(box, PATH));
      assert.equal(result.status, "handled", JSON.stringify(result));
      assert.equal(result.exitCode, 1);
      assert.ok(
        result.stdout.startsWith("error: p.md was updated but the update could not be confirmed\n"),
      );
      assert.ok(
        result.stdout.endsWith(
          "\naction: read the plan and rerun the command only if the change is missing\n",
        ),
      );
      assert.equal(openFds(), fds);
      const text = readFileSync(join(box.work, "p.md"), "utf8");
      assert.ok(text.includes("<!-- orch:closed 2026-02-03T04:05:06+00:00 -->"));
    } finally {
      chmodSync(box.work, 0o755);
    }
  }),
);

// The same replace-then-sync path serves pause, resume and plan reopen.
const SHUT = PLAN.replace("Owner thread: t-1", "<!-- orch:closed 2026-01-02T03:04:05+00:00 -->");
const HELD = PLAN.replace("Owner thread: t-1", '<!-- orch:paused {"plan": "r"} -->');
for (const [name, plan, run] of [
  [
    "pause",
    PLAN.replace("Threads", "Tags"),
    (box: Box) => runPlansPause(["--plan", "p.md", "--reason", "r"], envOf(box, PATH)),
  ],
  ["resume", HELD, (box: Box) => runPlansResume(["--plan", "p.md"], envOf(box, PATH))],
  ["plan reopen", SHUT, (box: Box) => runPlansReopen(["reopen", "p.md"], envOf(box, PATH))],
] as const)
  await test(
    `${name} after the plan was replaced is a loud exit 1`,
    { timeout: PROCESS_HANG_TIMEOUT_MS },
    withBox({ "p.md": plan }, (box) => {
      chmodSync(box.work, 0o300);
      try {
        const result = run(box);
        assert.equal(result.status, "handled", JSON.stringify(result));
        assert.equal(result.exitCode, 1);
        assert.ok(result.stdout.startsWith("error: p.md was updated but"));
        assert.notEqual(readFileSync(join(box.work, "p.md"), "utf8"), plan);
      } finally {
        chmodSync(box.work, 0o755);
      }
    }),
  );

await test(
  "the clock stamp is the current UTC second",
  { timeout: PROCESS_HANG_TIMEOUT_MS },
  withBox({ "p.md": PLAN }, (box) => {
    const firstSecond = Math.floor(Date.now() / 1000) * 1000;
    const result = runPlansReopen(["close", "p.md", "--note", "done"], envOf(box, PATH));
    assert.equal(result.status, "handled", JSON.stringify(result));
    const finishedAt = Date.now();
    const found = MARK.exec(readFileSync(join(box.work, "p.md"), "utf8"));
    assert.match(found?.[1] ?? "", STAMP);
    const stamped = Date.parse(found?.[1] ?? "");
    assert.ok(stamped >= firstSecond && stamped <= finishedAt, found?.[1]);
  }),
);

// The stamp is UTC: the process zone never reaches the file.
await test("the process zone never reaches the plan", { timeout: PROCESS_HANG_TIMEOUT_MS }, () => {
  const zone = process.env.TZ;
  const files = new Set<string>();
  try {
    for (const tz of ["Asia/Kolkata", "America/Los_Angeles", "UTC", undefined]) {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
      const box = build();
      try {
        assert.equal(
          runPlansReopen(
            ["close", "p.md", "--note", "x", "--now", "2026-02-03T23:30:00-03:00"],
            envOf(box, PATH),
          ).status,
          "handled",
        );
        files.add(readFileSync(join(box.work, "p.md"), "latin1"));
      } finally {
        release(box.dir);
      }
    }
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
  assert.equal(files.size, 1);
  assert.ok([...files][0]?.includes("orch:closed 2026-02-04T02:30:00+00:00") === true);
});

// A table without the canonical columns would need new ones: the port answers as it did before this
// pass (the refusals of `commands-plans` defer an existing plan) and creates nothing.
await test(
  "a table that needs new columns hands over as before without a lock file",
  { timeout: PROCESS_HANG_TIMEOUT_MS },
  withBox(
    {
      "p.md":
        "# P\n\n## Current state\n| ID | Item | State | Needs owner |\n| - | - | - | - |\n| a | A | pending | no |\n",
    },
    (box) => {
      const before = [tree(box.home), tree(box.work)];
      const result = runPlansReopen(["close", "p.md", "--note", "done"], envOf(box, PATH));
      assert.deepEqual(result, {
        status: "defer",
        reason: "plan is not a bare name that is absent",
      });
      assert.deepEqual([tree(box.home), tree(box.work)], before);
    },
  ),
);
