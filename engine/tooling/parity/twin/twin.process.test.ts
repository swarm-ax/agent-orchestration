// #617 twin replay T3a: the report over synthetic transcripts whose calls carry sentinel values.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import test from "node:test";

// The report names the engine and prints only counts and fixed words: no sentinel reaches stdout or
// stderr, no path outside the private work folder changes, and the work folder is gone afterwards.
// Without a working bwrap it prints the refusal instead, under the same guarantees. Transcripts it
// cannot read are counted, not printed, and a report with no form but `other` passing on real
// calls, or without the commands orch.py takes, exits 1, and so does one whose calls were all
// deferred. Given a native binary, or `--chain`, its report says so. A call of exactly
// `--self-check` is counted as excluded, not replayed. Its only stderr line, at the end of so few
// calls, is its progress: counts and seconds by phase.
import { PROCESS_HANG_TIMEOUT_MS } from "../../process-timeout.fixture.ts";
import { bwrapWorks, REFUSAL } from "./box.ts";
import { snapshot, touched } from "./tree.ts";
import { run } from "./twin.ts";

const TWIN = join(import.meta.dirname, "twin.ts");
const SENTINEL = "sentinel-7f3a9c";
const PROGRESS =
  /^progress: 4 of 4 calls; seconds on Python \d+, on the engine side \d+, on second runs 0, on copies and comparison \d+; 0 runs cut at the time limit or by a signal\n$/u;
const ASSETS = "version: 1\nupdated: 2026-11-20T09:00:00+00:00\npreferences: {}\nproviders: []\n";
const PLAN = `# Fixture plan

## Current state

- Owner thread: t-1

### Items

| ID | Item | State | PR / issue | Needs owner | Note | After | Updated | Asked at | Rejected decisions |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| item-1 | Seed item | pending | | no | | | | | |
`;

/** Every file under `root` whose bytes hold `text`, as paths relative to `root`. */
function holding(root: string, text: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => readFileSync(path).includes(text))
    .map((path) => path.slice(root.length + 1));
}

void test("the report holds no value of the calls it replayed, and writes only its work folder", () => {
  const top = mkdtempSync(join(tmpdir(), "ao-twin-report-"));
  try {
    const home = join(top, "home");
    const config = join(home, ".config", "agent-orchestration");
    mkdirSync(join(config, "plans"), { recursive: true });
    mkdirSync(join(home, ".local", "state", "agent-orchestration"), { recursive: true });
    writeFileSync(join(config, "assets.yaml"), ASSETS);
    writeFileSync(join(config, "plans", "p.md"), PLAN);
    const work = join(home, "work");
    mkdirSync(work);
    const transcripts = join(home, ".claude", "projects", "p");
    mkdirSync(transcripts, { recursive: true });
    const orch = "python3 ~/o/scripts/orch.py";
    const use = (command: string, cwd: string) =>
      JSON.stringify({
        type: "assistant",
        timestamp: new Date(Date.now() - 3_600_000).toISOString(),
        cwd,
        message: { content: [{ type: "tool_use", input: { command } }] },
      });
    const classify = `${orch} classify --size 1 --uncertainty 1 --deps 1 --consequences 1 --verification 1 --coordination 1`;
    writeFileSync(
      join(transcripts, "a.jsonl"),
      [
        use(classify, work),
        use(`${classify} 2>&1`, work),
        use(`${orch} item p item-1 --thread t-2 --note ${SENTINEL}`, work),
        use(`${orch} board --mine $${SENTINEL}`, work),
        use(`${orch} board`, join(home, SENTINEL)),
        use(`${orch} ${SENTINEL} --x`, work),
        use(`${orch} --self-check`, work),
      ].join("\n"),
    );
    const sessions = join(home, ".codex", "sessions", "2026");
    mkdirSync(sessions, { recursive: true });
    const at = new Date(Date.now() - 3_600_000).toISOString();
    writeFileSync(
      join(sessions, "s.jsonl"),
      [
        JSON.stringify({ timestamp: at, type: "session_meta", payload: { cwd: work } }),
        JSON.stringify({
          timestamp: at,
          type: "response_item",
          payload: { type: "function_call", arguments: JSON.stringify({ cmd: classify }) },
        }),
      ].join("\n"),
    );
    const scratch = join(top, "scratch");
    mkdirSync(scratch);
    const slots = mkdtempSync(join(tmpdir(), "ao-twin-slots-"));
    try {
      const before = snapshot(top);
      const done = spawnSync(process.execPath, [TWIN, "--hours", "48", "--scratch", scratch], {
        env: {
          HOME: home,
          PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
          LANG: "C.UTF-8",
          TMPDIR: join(top, "scratch"),
          AO_VERIFY_SLOT_DIR: slots,
        },
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      });
      assert.equal(done.signal, null, "the report finished");
      assert.equal(`${done.stdout}${done.stderr}`.includes(SENTINEL), false, "no sentinel printed");
      assert.deepEqual(
        touched(before, snapshot(top)),
        [],
        "no path outside the work folder changed",
      );
      assert.deepEqual(readdirSync(scratch), [], "the work folder is gone");
      assert.deepEqual(
        holding(top, SENTINEL),
        ["home/.claude/projects/p/a.jsonl"],
        "only the input",
      );
      if (!bwrapWorks()) {
        assert.equal(done.status, 1);
        assert.equal(done.stderr, `${REFUSAL}\n`);
        assert.equal(done.stdout, "");
        return;
      }
      assert.match(done.stderr, PROGRESS);
      assert.equal(done.status, 0);
      assert.deepEqual(done.stdout.split("\n").slice(1, 5), [
        "engine: node",
        "copies: made Python's again after each call",
        "unreadable transcripts: 0",
        "excluded calls: 1 of --self-check, the native binary's probe, not an orch.py call",
      ]);
      assert.deepEqual(done.stdout.split("\n").slice(6, -1), [
        "board: real 1 distinct of 1 calls (0 answered equal, 0 deferred without writing, 0 deferred but wrote, 0 diverged, 1 no working folder, 0 not reproducible, 0 equal on Python's turn); skipped 1 with a variable, 0 with a pattern, 0 unparsed; generated 0 distinct; real too few calls, generated too few calls",
        "classify: real 1 distinct of 3 calls (1 answered equal, 0 deferred without writing, 0 deferred but wrote, 0 diverged, 0 no working folder, 0 not reproducible, 0 equal on Python's turn); skipped 0 with a variable, 0 with a pattern, 0 unparsed; generated 0 distinct; real pass, generated too few calls",
        "item: real 1 distinct of 1 calls (1 answered equal, 0 deferred without writing, 0 deferred but wrote, 0 diverged, 0 no working folder, 0 not reproducible, 0 equal on Python's turn); skipped 0 with a variable, 0 with a pattern, 0 unparsed; generated 0 distinct; real pass, generated too few calls",
        "other: real 1 distinct of 1 calls (0 answered equal, 1 deferred without writing, 0 deferred but wrote, 0 diverged, 0 no working folder, 0 not reproducible, 0 equal on Python's turn); skipped 0 with a variable, 0 with a pattern, 0 unparsed; generated 0 distinct; real too few calls, generated too few calls",
        "real: 2 pass, 0 fail, 2 too few calls; generated: 0 pass, 0 fail, 4 too few calls",
      ]);
      const binary = join(top, "orch-native");
      writeFileSync(binary, '#!/bin/sh\nexec python3 -I "$AO_PYTHON_CLI" "$@"\n', { mode: 0o755 });
      const beforeNative = snapshot(top);
      const native = spawnSync(
        process.execPath,
        [TWIN, "--scratch", scratch, "--engine-bin", binary, "--chain"],
        {
          env: {
            HOME: home,
            PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
            TMPDIR: scratch,
            AO_VERIFY_SLOT_DIR: slots,
          },
          encoding: "utf8",
          timeout: PROCESS_HANG_TIMEOUT_MS,
        },
      );
      assert.equal(
        `${native.stdout}${native.stderr}`.includes(SENTINEL),
        false,
        "no sentinel printed",
      );
      const lines = native.stdout.split("\n");
      assert.match(native.stderr, PROGRESS);
      assert.deepEqual(
        [native.status, lines[1], lines[2]?.startsWith("copies: chained, ")],
        [1, "engine: native", true],
        "no form passes on calls the binary all handed to Python",
      );
      assert.deepEqual(
        lines.slice(6, -2).map((line) => line.includes("(0 answered equal, ")),
        [true, true, true, true],
        "the binary handed every call to Python",
      );
      const named = (pattern: RegExp) => lines.filter((line) => pattern.test(line)).length;
      assert.deepEqual(
        [
          named(/ \(0 answered equal, [1-9]\d* deferred without writing, /u),
          named(/, [1-9]\d* equal on Python's turn\)/u),
        ],
        [2, 1],
        "each form the binary handed over names its deferred calls, or the chain's turns for Python",
      );
      assert.deepEqual(readdirSync(scratch), [], "the native run's work folder is gone");
      assert.deepEqual(
        touched(beforeNative, snapshot(top)),
        [],
        "no path changed on the native run",
      );
      const lost = spawnSync(process.execPath, [TWIN, "--scratch", join(top, "absent")], {
        env: {
          HOME: home,
          PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
          TMPDIR: scratch,
          AO_VERIFY_SLOT_DIR: slots,
        },
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      });
      assert.deepEqual(
        [lost.status, lost.stdout, lost.stderr],
        [1, "", "the twin replay failed; action: rerun it\n"],
        "the work folder goes under --scratch",
      );
    } finally {
      rmSync(slots, { recursive: true, force: true });
    }
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});

void test("unreadable transcripts are counted, and no real call compared exits 1", () => {
  const top = mkdtempSync(join(tmpdir(), "ao-twin-unread-"));
  try {
    const home = join(top, "home");
    const transcripts = join(home, ".claude", "projects", "p");
    mkdirSync(transcripts, { recursive: true });
    mkdirSync(join(home, ".config", "agent-orchestration"), { recursive: true });
    mkdirSync(join(home, ".local", "state", "agent-orchestration"), { recursive: true });
    writeFileSync(join(transcripts, `${SENTINEL}-locked.jsonl`), "scripts/orch tick", { mode: 0 });
    symlinkSync(join(top, SENTINEL), join(transcripts, `${SENTINEL}-gone.jsonl`));
    mkdirSync(join(transcripts, `${SENTINEL}.jsonl`));
    const scratch = join(top, "scratch");
    mkdirSync(scratch);
    const done = spawnSync(process.execPath, [TWIN, "--scratch", scratch], {
      env: { HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, TMPDIR: scratch },
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(`${done.stdout}${done.stderr}`.includes(SENTINEL), false, "no sentinel printed");
    assert.equal(done.status, 1);
    if (!bwrapWorks()) return;
    const lines = done.stdout.split("\n");
    assert.deepEqual(
      [lines[3], lines.at(-2)],
      [
        "unreadable transcripts: 3",
        "real: 0 pass, 0 fail, 0 too few calls; generated: 0 pass, 0 fail, 0 too few calls",
      ],
    );
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});

void test("calls of no command orch.py takes never pass the report alone", () => {
  const top = mkdtempSync(join(tmpdir(), "ao-twin-other-"));
  try {
    const home = join(top, "home");
    const transcripts = join(home, ".claude", "projects", "p");
    mkdirSync(transcripts, { recursive: true });
    mkdirSync(join(home, ".config", "agent-orchestration"), { recursive: true });
    mkdirSync(join(home, ".local", "state", "agent-orchestration"), { recursive: true });
    const timestamp = new Date(Date.now() - 3_600_000).toISOString();
    const calls = [
      ["--help", home],
      ["no-such-command --x", home],
      ["tick --x", join(top, "gone")],
    ].map(([words, cwd]) => {
      const content = [{ type: "tool_use", input: { command: `scripts/orch.py ${words}` } }];
      return JSON.stringify({ type: "assistant", timestamp, cwd, message: { content } });
    });
    writeFileSync(join(transcripts, "a.jsonl"), calls.join("\n"));
    const scratch = join(top, "scratch");
    mkdirSync(scratch);
    const done = spawnSync(process.execPath, [TWIN, "--scratch", scratch], {
      env: { HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, TMPDIR: scratch },
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(done.status, 1);
    if (!bwrapWorks()) return;
    assert.deepEqual(done.stdout.split("\n").slice(6, -1), [
      "other: real 2 distinct of 2 calls (0 answered equal, 2 deferred without writing, 0 deferred but wrote, 0 diverged, 0 no working folder, 0 not reproducible, 0 equal on Python's turn); skipped 0 with a variable, 0 with a pattern, 0 unparsed; generated 0 distinct; real too few calls, generated too few calls",
      "tick: real 1 distinct of 1 calls (0 answered equal, 0 deferred without writing, 0 deferred but wrote, 0 diverged, 1 no working folder, 0 not reproducible, 0 equal on Python's turn); skipped 0 with a variable, 0 with a pattern, 0 unparsed; generated 0 distinct; real too few calls, generated too few calls",
      "real: 0 pass, 0 fail, 2 too few calls; generated: 0 pass, 0 fail, 2 too few calls",
    ]);
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});

void test("without the commands orch.py takes the report says so and exits 1", () => {
  const top = mkdtempSync(join(tmpdir(), "ao-twin-commands-"));
  const write = process.stderr.write.bind(process.stderr);
  let said = "";
  try {
    writeFileSync(join(top, "orch.py"), "print('no commands')\n");
    process.stderr.write = (text: string) => ((said += text), true);
    const code = run(["--scratch", top], { HOME: top }, join(top, "orch.py"));
    process.stderr.write = write;
    assert.deepEqual(
      [code, said, readdirSync(top)],
      [
        1,
        "the twin replay could not list orch.py's commands; action: run it where python3 runs orch.py\n",
        ["orch.py"],
      ],
    );
  } finally {
    process.stderr.write = write;
    rmSync(top, { recursive: true, force: true });
  }
});

void test("a flag the report does not take, or no home, prints its usage and exits 2", () => {
  const cases: [string[], string][] = [
    [["--hourz"], "/nonexistent"],
    [["--hours", "0"], "/nonexistent"],
    [["--hours", "x"], "/nonexistent"],
    [["--min-distinct", "0"], "/nonexistent"],
    [["--min-distinct", "1.5"], "/nonexistent"],
    [["extra"], "/nonexistent"],
    [["--chain=yes"], "/nonexistent"],
    [["--engine-bin", "twin.ts"], "/nonexistent"],
    [["--engine-bin", "/nonexistent/orch"], "/nonexistent"],
    [["--engine-bin", import.meta.dirname], "/nonexistent"],
    [["--engine-bin", import.meta.filename], "/nonexistent"],
    [["--engine-bin", `${"../".repeat(20)}bin/sh`], "/nonexistent"],
    [[], ""],
  ];
  for (const [flags, home] of cases) {
    const done = spawnSync(process.execPath, [TWIN, ...flags], {
      cwd: import.meta.dirname,
      env: { HOME: home, PATH: "/usr/bin:/bin" },
      encoding: "utf8",
    });
    assert.equal(done.status, 2, flags.join(" "));
    assert.equal(done.stdout, "");
    assert.match(done.stderr, /^usage: node tooling\/parity\/twin\/twin\.ts /u);
  }
});

void test("without bwrap on PATH the report prints only the refusal and writes nothing", () => {
  const top = mkdtempSync(join(tmpdir(), "ao-twin-refused-"));
  try {
    const done = spawnSync(process.execPath, [TWIN, "--scratch", top], {
      env: { HOME: top, PATH: dirname(process.execPath) },
      encoding: "utf8",
    });
    assert.deepEqual([done.status, done.stdout, done.stderr], [1, "", `${REFUSAL}\n`]);
    assert.deepEqual(readdirSync(top), []);
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});

void test("repeatable --command filters replayed calls and rejects empty or unknown names", () => {
  const top = mkdtempSync(join(tmpdir(), "ao-twin-cmd-filter-"));
  try {
    const missing = spawnSync(process.execPath, [TWIN, "--command"], {
      env: { HOME: top, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` },
      encoding: "utf8",
    });
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /error: --command requires a non-empty command name; action:/u);

    const empty = spawnSync(process.execPath, [TWIN, "--command", "   "], {
      env: { HOME: top, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` },
      encoding: "utf8",
    });
    assert.equal(empty.status, 2);
    assert.match(empty.stderr, /error: --command requires a non-empty command name; action:/u);

    const unknown = spawnSync(process.execPath, [TWIN, "--command", "no-such-cmd"], {
      env: { HOME: top, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` },
      encoding: "utf8",
    });
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /error: unknown --command "no-such-cmd"; action:/u);

    if (!bwrapWorks()) return;
    const home = join(top, "home");
    const config = join(home, ".config", "agent-orchestration");
    mkdirSync(join(config, "plans"), { recursive: true });
    mkdirSync(join(home, ".local", "state", "agent-orchestration"), { recursive: true });
    writeFileSync(join(config, "assets.yaml"), ASSETS);
    writeFileSync(join(config, "plans", "p.md"), PLAN);
    const work = join(home, "work");
    mkdirSync(work);
    const transcripts = join(home, ".claude", "projects", "p");
    mkdirSync(transcripts, { recursive: true });
    const orch = "python3 ~/o/scripts/orch.py";
    const use = (command: string) =>
      JSON.stringify({
        type: "assistant",
        timestamp: new Date(Date.now() - 3_600_000).toISOString(),
        cwd: work,
        message: { content: [{ type: "tool_use", input: { command } }] },
      });
    writeFileSync(
      join(transcripts, "a.jsonl"),
      [
        use(
          `${orch} classify --size 1 --uncertainty 1 --deps 1 --consequences 1 --verification 1 --coordination 1`,
        ),
        use(`${orch} board --mine`),
        use(`${orch} tick`),
      ].join("\n"),
    );
    const scratch = join(top, "scratch");
    mkdirSync(scratch);
    const done = spawnSync(
      process.execPath,
      [TWIN, "--scratch", scratch, "--command", "classify", "--command", "board"],
      {
        env: { HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, TMPDIR: scratch },
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      },
    );
    assert.equal(done.status, 0, done.stderr);
    assert.match(done.stderr, /^progress: 2 of 2 calls;/u);
    assert.match(done.stdout, /^classify:/mu);
    assert.match(done.stdout, /^board:/mu);
    assert.doesNotMatch(done.stdout, /^tick:/mu);

    // Without --scratch, twin creates ao-scratch-<uid> under scratchRoot() for the P6a pruner.
    const defaultTmp = join(top, "default-tmp");
    mkdirSync(defaultTmp);
    const withDefault = spawnSync(process.execPath, [TWIN, "--command", "classify"], {
      env: {
        HOME: home,
        PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
        TMPDIR: defaultTmp,
        AO_TEST_TMPDIR: defaultTmp,
      },
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(withDefault.status, 0, withDefault.stderr);
    assert.deepEqual(readdirSync(defaultTmp), [`ao-scratch-${String(process.getuid?.())}`]);
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});
