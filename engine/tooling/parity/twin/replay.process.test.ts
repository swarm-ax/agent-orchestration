// #617 twin replay T2: calls replayed on both engines over a fake home. Python's writes reach only
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import process from "node:process";
import test from "node:test";

// its copy, no real path changes (the whole home is hashed before and after), an answer the engine
// gives is compared, a deferred call must leave the engine's copy as it was, a resync carries
// Python's writes over to the engine's copy and undoes the engine's, an id the calls found keeps
// its value, a time is pinned where the form takes `--now` and hidden elsewhere, and the work
// folder is gone afterwards. Neither side reaches a daemon socket, and a home under /tmp and real
// folders behind links replay alike. A call whose folder the boxes cannot reach is not compared. A
// native binary's call that it hands to Python, printing nothing, counts as deferred, its answer is
// compared like Node's, and a run cut at its time limit is no answer. A call the engine answers
// otherwise runs on Python again from the same start: only a time Python's two runs show at two
// precisions, and the engine at the second's, is excused, so such a time makes a call not
// reproducible, while a random value still diverges, and the third copy keeps Python's state for
// the next call. A first or second Python run cut at its time limit tells nothing, and the second
// run's later window hides no time of the first runs. Without a working bwrap the replay refuses
// before it copies anything.
import { PROCESS_HANG_TIMEOUT_MS } from "../../process-timeout.fixture.ts";
import { bwrapWorks, REFUSAL } from "./box.ts";
import {
  inFakeHome,
  ORCH,
  STAMPS,
  STAMPS_ENGINE,
  type Fixture,
} from "./replay-fixtures.process.test.ts";
import { replay, type Call, type Row } from "./replay.ts";
import { same, snapshot, touched } from "./tree.ts";

const CLASSIFY =
  "classify --size 1 --uncertainty 1 --deps 1 --consequences 1 --verification 1 --coordination 1".split(
    " ",
  );
const THREAD = "3c9d8e7f-6a5b-4c4d-8e3f-2a1b0c9d8e7f";
const GIVEN = "0b7e6f5d-1c2a-4b3e-9f8d-7a6b5c4d3e2f";
// An engine that writes into its copy on `item` and still says it deferred, and answers anything
// else unlike Python, with an error line while that write is still in its copy. Without
// `AO_ENGINE=ts` it prints nothing.
const FAKE = `import { existsSync, writeFileSync } from "node:fs";
const [command] = JSON.parse(process.argv[2]);
if (process.env.AO_ENGINE !== "ts") process.exit(3);
const wrote = process.env.HOME + "/.config/agent-orchestration/engine-wrote";
if (command === "item") writeFileSync(wrote, "x\\n");
const stderr = existsSync(wrote) ? "left over\\n" : "";
const answer = { deferred: false, exit: 0, stdout: "not python's\\n", stderr };
const deferred = { deferred: true, exit: null, stdout: "", stderr: "" };
process.stdout.write(JSON.stringify(command === "item" ? deferred : answer));
`;
// A native binary that, with `AO_ENGINE=ts` and a skill folder around the Python it is given, answers
// `classify` as Python does, hands `item` to that Python, writes into its copy before it hands `log`
// over, and prints before it hands `noisy` and `loud` over.
const NATIVE = (orch: string) => `#!/bin/sh
[ "$AO_ENGINE" = ts ] || exit 3
[ -f "\${AO_PYTHON_CLI%/scripts/orch.py}/catalog.yaml" ] || exit 4
case "$1" in
  classify) export _AO_LAUNCHER_PID=$$; exec python3 -I ${orch} "$@" ;;
  log) echo x > "$HOME/.config/agent-orchestration/engine-wrote" ;;
  noisy) echo printed ;;
  loud) echo printed >&2 ;;
esac
exec python3 -I "$AO_PYTHON_CLI" "$@"
`;
/** The replay's rows over `fixture`, checking that no real path changed and no work folder is left;
 *  without a working bwrap, its refusal instead. */
function replayed(fixture: Fixture, calls: readonly Call[], options = fixture.options) {
  const before = snapshot(fixture.home);
  if (!bwrapWorks()) {
    assert.throws(() => replay(calls, options), { message: REFUSAL });
    return undefined;
  }
  const rows = replay(calls, options);
  assert.deepEqual(touched(before, snapshot(fixture.home)), [], "no real path changed");
  assert.equal(same(before, snapshot(fixture.home)), true);
  assert.deepEqual(readdirSync(fixture.scratch), [], "the work folder is gone");
  return rows;
}

void test("a replay writes only into its copies and compares each call", () =>
  inFakeHome((fixture) => {
    const rows = replayed(fixture, [
      { argv: CLASSIFY, cwd: fixture.work },
      { argv: ["item", "p", "item-1", "--owner-thread", "t-2"], cwd: fixture.work },
      { argv: ["item", "p", "item-1", "--state", "in progress"], cwd: fixture.work },
      { argv: ["board"], cwd: join(fixture.home, "gone") },
    ]);
    if (rows === undefined) return;
    // The third call rewrites the plan on both sides: it is equal only if the resync carried
    // Python's owner thread over, and its Updated column only if both had the same --now.
    assert.deepEqual(
      rows.map((row) => [row.command, row.verdict, row.pinned, row.wrote > 0, row.reran]),
      [
        ["classify", "answered equal", false, false, false],
        ["item", "answered equal", true, true, false],
        ["item", "answered equal", true, true, false],
        ["board", "no working folder", false, false, false],
      ],
    );
  }));

void test("a home under /tmp, and real folders behind links, replay alike", async () => {
  await inFakeHome((fixture) => {
    const rows = replayed(fixture, [{ argv: CLASSIFY, cwd: fixture.work }]);
    assert.deepEqual(rows?.map((row) => row.verdict) ?? [], bwrapWorks() ? ["answered equal"] : []);
  }, "/tmp");
  await inFakeHome((fixture) => {
    const linked = join(fixture.top, "linked");
    mkdirSync(linked);
    for (const name of ["config", "state"] as const) {
      renameSync(fixture.options.real[name], join(linked, name));
      symlinkSync(join(linked, name), fixture.options.real[name]);
    }
    const before = snapshot(linked);
    const call = { argv: ["item", "p", "item-1", "--state", "in progress"], cwd: fixture.work };
    const rows = replayed(fixture, [call]);
    assert.deepEqual(touched(before, snapshot(linked)), [], "the folders behind the links");
    if (rows === undefined) return;
    assert.deepEqual(
      rows.map((row) => [row.verdict, row.wrote > 0]),
      [["answered equal", true]],
    );
  });
});

void test("an engine that writes while it defers, or answers unlike Python, is caught", () =>
  inFakeHome((fixture) => {
    const fake = join(fixture.top, "fake-engine.mjs");
    writeFileSync(fake, FAKE);
    const calls = [
      { argv: ["item", "p", "item-1", "--owner-thread", "t-2"], cwd: fixture.work },
      { argv: CLASSIFY, cwd: fixture.work },
    ];
    const rows = replayed(fixture, calls, {
      ...fixture.options,
      engine: [process.execPath, fake],
    });
    if (rows === undefined) return;
    assert.deepEqual(
      rows.map((row) => [row.command, row.verdict, row.differences]),
      [
        ["item", "deferred but wrote", []],
        ["classify", "diverged", [{ where: "stdout", line: 1 }]],
      ],
    );
  }));

void test("a native binary's call handed to Python is deferred, and its answer is compared", () =>
  inFakeHome((fixture) => {
    const binary = join(fixture.top, "orch-native");
    writeFileSync(binary, NATIVE(ORCH));
    chmodSync(binary, 0o755);
    const calls = [
      { argv: ["item", "p", "item-1", "--owner-thread", "t-2"], cwd: fixture.work },
      { argv: CLASSIFY, cwd: fixture.work },
      { argv: ["log"], cwd: fixture.work },
      { argv: ["noisy"], cwd: fixture.work },
      { argv: ["loud"], cwd: fixture.work },
    ];
    const rows = replayed(fixture, calls, { ...fixture.options, native: binary });
    if (rows === undefined) return;
    assert.deepEqual(
      rows.map((row) => [row.command, row.verdict, row.differences]),
      [
        ["item", "deferred without writing", []],
        ["classify", "answered equal", []],
        ["log", "deferred but wrote", []],
        ["noisy", "diverged", [{ where: "exit" }]],
        ["loud", "diverged", [{ where: "exit" }]],
      ],
    );
  }));

void test("a call whose folder the boxes cannot reach is not compared, on either engine", () =>
  inFakeHome((fixture) => {
    const link = join(mkdtempSync(join("/tmp", "ao-twin-link-")), "work");
    try {
      symlinkSync(import.meta.dirname, link);
      const binary = join(fixture.top, "orch-native");
      writeFileSync(binary, NATIVE(ORCH));
      chmodSync(binary, 0o755);
      for (const options of [fixture.options, { ...fixture.options, native: binary }]) {
        const rows = replayed(fixture, [{ argv: CLASSIFY, cwd: link }], options);
        if (rows !== undefined)
          assert.deepEqual(
            rows.map((row) => row.verdict),
            ["no working folder"],
          );
      }
    } finally {
      rmSync(dirname(link), { recursive: true, force: true });
    }
  }));

void test("a native binary cut at its time limit gives no answer, even beside a cut Python", () =>
  inFakeHome((fixture) => {
    const skill = join(fixture.top, "skill");
    mkdirSync(join(skill, "scripts"), { recursive: true });
    writeFileSync(join(skill, "catalog.yaml"), "");
    writeFileSync(join(skill, "scripts", "orch.py"), "import time\ntime.sleep(30)\n");
    const binary = join(fixture.top, "orch-native");
    writeFileSync(binary, "#!/bin/sh\nexec sleep 30\n");
    chmodSync(binary, 0o755);
    const orch = join(skill, "scripts", "orch.py");
    const options = { ...fixture.options, orch, native: binary, timeoutMs: 1_000 };
    const rows = replayed(fixture, [{ argv: ["hang"], cwd: fixture.work }], options);
    if (rows !== undefined)
      assert.deepEqual(
        rows.map((row) => [row.verdict, row.differences]),
        [["diverged", [{ where: "exit" }]]],
      );
  }));

void test("an id the calls found keeps its value, and a time is pinned or hidden", () =>
  inFakeHome((fixture) => {
    const [orch, engine] = [join(fixture.top, "stamps.py"), join(fixture.top, "stamps.mjs")];
    writeFileSync(orch, STAMPS);
    writeFileSync(engine, STAMPS_ENGINE);
    const calls = [
      ["stamp"],
      ["pinned"],
      ["fail"],
      ["fresh"],
      ["echo", GIVEN],
      ["read", "seed"],
      ["mint"],
      ["read", "minted"],
      ["env"],
    ].map((argv) => ({ argv, cwd: fixture.work }));
    const rows = replayed(fixture, calls, {
      ...fixture.options,
      env: { ...fixture.options.env, CODEX_THREAD_ID: THREAD },
      orch,
      engine: [process.execPath, engine],
    });
    if (rows === undefined) return;
    // The given id, the one already in a file, the one Python wrote and the one in the environment
    // stay as they are, so a fresh id on the engine's side is a difference; two fresh ids are not.
    assert.deepEqual(
      rows.map((row) => [row.command, row.verdict, row.pinned]),
      [
        ["stamp", "answered equal", false],
        ["pinned", "answered equal", true],
        ["fail", "answered equal", false],
        ["fresh", "answered equal", false],
        ["echo", "diverged", false],
        ["read", "diverged", false],
        ["mint", "deferred without writing", false],
        ["read", "diverged", false],
        ["env", "diverged", false],
      ],
    );
  }));

void test("a time Python does not repeat is not reproducible; a random value still diverges", () =>
  inFakeHome((fixture) => {
    const [orch, engine] = [join(fixture.top, "stamps.py"), join(fixture.top, "stamps.mjs")];
    writeFileSync(orch, STAMPS);
    writeFileSync(engine, STAMPS_ENGINE);
    mkdirSync(join(fixture.options.real.config, "drops"));
    writeFileSync(join(fixture.options.real.config, "drops", "seed"), "");
    const calls = [
      ["token"],
      ["badtoken"],
      ["keep"],
      ["read", "kept"],
      ["emptied"],
      ["drop"],
      ["list"],
      ["late"],
      ["bump"],
      ["ahead"],
      ["summary"],
      ["handed"],
      ["marked"],
      ["stash"],
      ["peek"],
    ].map((argv) => ({ argv, cwd: fixture.work }));
    const options = { ...fixture.options, orch, engine: [process.execPath, engine] };
    const rows = replayed(fixture, calls, options);
    if (rows === undefined) return;
    // `read` reads Python's token, not the one Python's second run kept, and `list` lists the file
    // Python dropped, not the one its second run dropped. The dropped file's name is random. The
    // second run of `late` prints its time after the first window, still hidden, and the second run
    // of `bump` starts from the count the first one did. The engine's time three seconds ahead is
    // outside the first window, so the later window of Python's second run does not hide it. The
    // engine's time in milliseconds is not one of Python's times in seconds. A random token Python
    // prints or keeps is no mark, so it diverges, as an emptied file does. Both of Python's runs are
    // told they were handed off, so neither prints the engine's precision; `marked` is not
    // reproducible because Python's two runs print its time at two precisions, the engine at the
    // second's, after the first window, where only the second run's own window reads it as a time.
    // `peek`'s second run finds only the file the first run of `stash` left, as the third copy was
    // made Python's again.
    const where = (differences: Row["differences"]) =>
      differences.map((at) => ("line" in at ? `${at.where} ${at.line}` : `${at.where}`));
    assert.deepEqual(
      rows.map((row) => [row.command, row.verdict, where(row.differences)]),
      [
        ["token", "diverged", ["stdout 2"]],
        ["badtoken", "diverged", ["stdout 2"]],
        ["keep", "diverged", ["tree 1"]],
        ["read", "diverged", ["stdout 1"]],
        ["emptied", "diverged", ["tree 1"]],
        ["drop", "diverged", ["stdout 1", "tree"]],
        ["list", "diverged", ["stdout 3"]],
        ["late", "diverged", ["stdout 1"]],
        ["bump", "diverged", ["tree"]],
        ["ahead", "diverged", ["stdout 1"]],
        ["summary", "diverged", ["tree 1"]],
        ["handed", "diverged", ["stdout 1"]],
        ["marked", "not reproducible", ["stdout 1"]],
        ["stash", "diverged", ["tree"]],
        ["peek", "not reproducible", ["stdout 1"]],
      ],
    );
  }));

void test("a Python run cut at its time limit leaves the call diverged; a cut first one runs once", () =>
  inFakeHome((fixture) => {
    const [orch, engine] = [join(fixture.top, "stamps.py"), join(fixture.top, "stamps.mjs")];
    writeFileSync(orch, STAMPS);
    writeFileSync(engine, STAMPS_ENGINE);
    const options = {
      ...fixture.options,
      orch,
      engine: [process.execPath, engine],
      timeoutMs: PROCESS_HANG_TIMEOUT_MS,
    };
    const calls = [["slow"], ["cutfirst"]].map((argv) => ({ argv, cwd: fixture.work }));
    const rows = replayed(fixture, calls, options);
    if (rows !== undefined)
      assert.deepEqual(
        rows.map((row) => [row.verdict, row.reran, row.differences]),
        [
          ["diverged", true, [{ where: "stdout", line: 1 }]],
          ["diverged", false, [{ where: "exit" }, { where: "stdout", line: 1 }]],
        ],
      );
  }));

void test("both sides see a path under /tmp that the call names", () =>
  inFakeHome((fixture) => {
    const [orch, engine] = [join(fixture.top, "stamps.py"), join(fixture.top, "stamps.mjs")];
    writeFileSync(orch, STAMPS);
    writeFileSync(engine, STAMPS_ENGINE);
    const named = mkdtempSync(join("/tmp", "ao-twin-named-"));
    try {
      writeFileSync(join(named, "receipt.json"), "kept\n");
      const call = { argv: ["file", join(named, "receipt.json")], cwd: fixture.work };
      const options = { ...fixture.options, orch, engine: [process.execPath, engine] };
      const rows = replayed(fixture, [call], options);
      if (rows !== undefined)
        assert.deepEqual(
          rows.map((row) => row.verdict),
          ["answered equal"],
        );
    } finally {
      rmSync(named, { recursive: true, force: true });
    }
  }));

void test("neither side reaches a daemon socket the caller's environment names", () =>
  inFakeHome(async (fixture) => {
    const [orch, engine] = [join(fixture.top, "stamps.py"), join(fixture.top, "stamps.mjs")];
    writeFileSync(orch, STAMPS);
    writeFileSync(engine, STAMPS_ENGINE);
    const runtime = join(fixture.top, "runtime");
    mkdirSync(join(runtime, "ao"), { recursive: true, mode: 0o700 });
    let reached = 0;
    const server = createServer((socket) => {
      reached++;
      socket.destroy();
    });
    await new Promise<void>((listening) => server.listen(join(runtime, "ao", "d.sock"), listening));
    try {
      const env = { ...fixture.options.env, XDG_RUNTIME_DIR: runtime, AO_NO_DAEMON: "0" };
      const options = { ...fixture.options, env, orch, engine: [process.execPath, engine] };
      const rows = replayed(fixture, [{ argv: ["daemon"], cwd: fixture.work }], options);
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(reached, 0, "no side dialled the daemon");
      if (rows !== undefined)
        assert.deepEqual(
          rows.map((row) => row.verdict),
          ["answered equal"],
        );
    } finally {
      server.close();
    }
  }));

void test("without a working bwrap the replay refuses before it copies anything", () =>
  inFakeHome((fixture) => {
    const path = process.env["PATH"];
    process.env["PATH"] = join(fixture.top, "no-bin");
    try {
      assert.throws(() => replay([{ argv: CLASSIFY, cwd: fixture.work }], fixture.options), {
        message: REFUSAL,
      });
    } finally {
      process.env["PATH"] = path;
    }
    assert.deepEqual(readdirSync(fixture.scratch), [], "nothing was copied");
  }));
