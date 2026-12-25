// #617 twin replay T2: calls replayed on both engines over a fake home. Python's writes reach only
// its copy, no real path changes (the whole home is hashed before and after), an answer the engine
// gives is compared, a deferred call must leave the engine's copy as it was, a resync carries
// Python's writes over to the engine's copy and undoes the engine's, an id the calls found keeps
// its value, a time is pinned where the form takes `--now` and hidden elsewhere, and the work
// folder is gone afterwards. Neither side reaches a daemon socket, and a home under /tmp and real
// folders behind links replay alike. A call whose folder the boxes cannot reach is not compared. A
// native binary's call that it hands to Python, printing nothing, counts as deferred, its answer is
// compared like Node's, and a run cut at its time limit is no answer. A call the engine answers
// otherwise runs on Python again from the same start: only a time Python's two runs show at other
// precisions is excused, so such a time makes a call not reproducible, while a random value still
// diverges, and the third copy keeps Python's state for the next call. A first or second Python run
// cut at its time limit tells nothing, and the second run's later window hides no time of the first
// runs. Without a working bwrap the replay refuses before it copies anything.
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
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import test from "node:test";

import { bwrapWorks, REFUSAL } from "./box.ts";
import { replay, type Call, type ReplayOptions, type Row } from "./replay.ts";
import { same, snapshot, touched } from "./tree.ts";

const ORCH = join(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");
const ASSETS = "version: 1\nupdated: 2026-11-20T09:00:00+00:00\npreferences: {}\nproviders: []\n";
const PLAN = `# Fixture plan

## Current state

- Owner thread: t-1

### Items

| ID | Item | State | PR / issue | Needs owner | Note | After | Updated | Asked at | Rejected decisions |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| item-1 | Seed item | pending | | no | | | | | |
`;
const CLASSIFY =
  "classify --size 1 --uncertainty 1 --deps 1 --consequences 1 --verification 1 --coordination 1".split(
    " ",
  );
const SEED = "8f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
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
// A Python side that prints its time with or without `--now`, a given id, an id in a file, an id
// from its environment, or a fresh id, fails with exit 3, writes a fresh id into its copy, and
// dials the daemon unless told not to. It also prints a random token between two fixed lines, keeps
// one in a file, drops a file with a random name, lists the dropped files, prints its time later on
// the third copy, counts its calls in its copy, prints its time at 5 decimals and stalls on the
// third copy after printing it at 6 for `slow`, stalls on its own copy for `cutfirst`, and prints
// its time only after a pause on the third copy for `ahead`. Its engine
// prints the time or a fresh id, fails alike, defers the write, and dials alike; it prints its own
// token, after the wrong last line for `badtoken`, keeps its own, answers `drop`, `late` and
// `bump` otherwise without writing, lists one file too many, answers `cutfirst` as the third
// copy does, and prints a time three seconds ahead for `ahead`. For `summary`, Python writes its
// time in seconds into a worktrees summary, at 5 decimals and at 6 on the third copy, and the engine
// writes it in milliseconds. For `emptied`, Python keeps a token and the engine an empty file.
// Python prints its time in seconds: for `handed` at 6 decimals when told it was handed off and at 1
// otherwise, and for `marked`, when told so, at 5 decimals and at 6 after a pause on the third
// copy; the engine prints its own at 1 decimal, as for `slow` and `peek`. For `stash`, Python's
// first and second runs each leave their own file; for `peek`, Python prints which of the two it
// finds and its time, at 5 decimals and at 6 on the third copy, and the engine the first alone.
const STAMPS = `import datetime, os, secrets, socket, sys, time, uuid
command, *rest = sys.argv[1:]
if rest == ["--now"]:
    pinned = "argument --now: expected one argument"
    sys.exit(f"orch.py {command}: error: " + (pinned if command == "pinned" else "unrecognized arguments: --now"))
config = os.path.expanduser("~/.config/agent-orchestration")
state = os.path.expanduser("~/.local/state/agent-orchestration")
now = datetime.datetime.now(datetime.timezone.utc)
if command == "stamp":
    print(now.isoformat(timespec="milliseconds").replace("+00:00", "Z"))
elif command == "pinned":
    print(rest[rest.index("--now") + 1] if "--now" in rest else now.isoformat())
elif command == "fail":
    sys.exit(3)
elif command == "echo":
    print(rest[0])
elif command == "file":
    print(open(rest[0]).read(), end="")
elif command == "fresh":
    print(uuid.uuid4())
elif command == "env":
    print(os.environ["CODEX_THREAD_ID"])
elif command == "daemon":
    if os.environ.get("AO_NO_DAEMON") != "1":
        socket.socket(socket.AF_UNIX).connect(os.environ["XDG_RUNTIME_DIR"] + "/ao/d.sock")
elif command == "mint":
    with open(os.path.join(config, "minted"), "w") as out:
        out.write(str(uuid.uuid4()))
elif command in ("token", "badtoken"):
    print("held", secrets.token_hex(16), "end", sep="\\n")
elif command in ("keep", "emptied"):
    with open(os.path.join(config, "kept"), "w") as out:
        out.write(secrets.token_hex(16))
elif command == "drop":
    open(os.path.join(config, "drops", secrets.token_hex(8)), "w").close()
    print("dropped")
elif command == "late":
    if os.environ["TMPDIR"].endswith("again.tmp"):
        time.sleep(1.5)
    print(datetime.datetime.now(datetime.timezone.utc).isoformat())
elif command == "bump":
    path = os.path.join(config, "count")
    count = int(open(path).read()) if os.path.exists(path) else 0
    print(count)
    with open(path, "w") as out:
        out.write(str(count + 1))
elif command == "slow":
    if os.environ["TMPDIR"].endswith("again.tmp"):
        print("%.6f" % time.time(), flush=True)
        time.sleep(30)
    print("%.5f" % time.time())
elif command == "cutfirst":
    if os.environ["TMPDIR"].endswith("python.tmp"):
        time.sleep(30)
    print("x")
elif command == "ahead":
    if os.environ["TMPDIR"].endswith("again.tmp"):
        time.sleep(3.5)
    stamp = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds")
    print(stamp.replace("+00:00", "Z"))
elif command == "list":
    print("\\n".join(sorted(os.listdir(os.path.join(config, "drops")))))
elif command == "handed":
    print("%.*f" % (6 if os.environ.get("_AO_HANDED_OFF") == "1" else 1, time.time()))
elif command == "marked":
    digits = 6 if os.environ["TMPDIR"].endswith("again.tmp") else 5
    if digits == 6:
        time.sleep(1.5)
    print("%.*f" % (digits, time.time()) if os.environ.get("_AO_HANDED_OFF") == "1" else "unmarked")
elif command == "stash":
    open(os.path.join(config, "second" if os.environ["TMPDIR"].endswith("again.tmp") else "first"), "w").close()
elif command == "peek":
    digits = 6 if os.environ["TMPDIR"].endswith("again.tmp") else 5
    print(*[os.path.exists(os.path.join(config, name)) for name in ("first", "second")], "%.*f" % (digits, time.time()))
elif command == "summary":
    digits = 6 if os.environ["TMPDIR"].endswith("again.tmp") else 5
    with open(os.path.join(state, ".worktrees-ab.json"), "w") as out:
        out.write('{"repo": "ab", "at": %.*f}\\n' % (digits, time.time()))
else:
    with open(os.path.join(config, rest[0])) as given:
        print(given.read())
`;
const STAMPS_ENGINE = `import { randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
const argv = JSON.parse(process.argv[2]);
const [command] = argv;
const at = argv.indexOf("--now");
const answers = {
  stamp: [0, new Date().toISOString() + "\\n"],
  pinned: [0, (at < 0 ? new Date().toISOString() : argv[at + 1]) + "\\n"],
  fail: [3, ""],
  daemon: [0, ""],
};
if (command === "file") answers.file = [0, readFileSync(argv[1], "utf8")];
const config = process.env.HOME + "/.config/agent-orchestration";
const token = randomBytes(16).toString("hex");
answers.token = [0, "held\\n" + token + "\\nend\\n"];
answers.badtoken = [0, "held\\n" + token + "\\nother\\n"];
answers.handed = answers.marked = answers.slow = [0, (Date.now() / 1000).toFixed(1) + "\\n"];
answers.stash = [0, ""];
answers.peek = [0, "True False " + answers.slow[1]];
answers.drop = [0, "not dropped\\n"];
answers.late = [0, "never\\n"];
answers.bump = [0, "0\\n"];
answers.cutfirst = [0, "x\\n"];
answers.ahead = [0, new Date(Date.now() + 3000).toISOString() + "\\n"];
if (command === "keep") (writeFileSync(config + "/kept", token), (answers.keep = [0, ""]));
if (command === "emptied") (writeFileSync(config + "/kept", ""), (answers.emptied = [0, ""]));
const summary = process.env.HOME + "/.local/state/agent-orchestration/.worktrees-ab.json";
if (command === "summary") (writeFileSync(summary, \`{"repo": "ab", "at": \${Date.now()}}\\n\`), (answers.summary = [0, ""]));
if (command === "list") answers.list = [0, [...readdirSync(config + "/drops").sort(), "extra"].join("\\n") + "\\n"];
const [exit, stdout] = answers[command] ?? [0, randomUUID() + "\\n"];
const answer = { deferred: false, exit, stdout, stderr: "" };
const deferred = { deferred: true, exit: null, stdout: "", stderr: "" };
const reply = () => process.stdout.write(JSON.stringify(command === "mint" ? deferred : answer));
if (command !== "daemon" || process.env.AO_NO_DAEMON === "1") reply();
else {
  const socket = connect(process.env.XDG_RUNTIME_DIR + "/ao/d.sock");
  socket.on("connect", () => (socket.destroy(), reply())).on("error", reply);
}
`;

interface Fixture {
  readonly top: string;
  readonly home: string;
  readonly work: string;
  readonly scratch: string;
  readonly options: ReplayOptions;
}

/** `check` over a fake home with a plan, assets and a work folder under `parent`, removed afterwards. */
async function inFakeHome(
  check: (fixture: Fixture) => void | Promise<void>,
  parent = tmpdir(),
): Promise<void> {
  const top = mkdtempSync(join(parent, "ao-twin-replay-"));
  try {
    const home = join(top, "home");
    const real = {
      config: join(home, ".config", "agent-orchestration"),
      state: join(home, ".local", "state", "agent-orchestration"),
    };
    mkdirSync(join(real.config, "plans"), { recursive: true });
    mkdirSync(real.state, { recursive: true });
    writeFileSync(join(real.config, "assets.yaml"), ASSETS);
    writeFileSync(join(real.config, "plans", "p.md"), PLAN);
    writeFileSync(join(real.config, "seed"), SEED);
    const work = join(home, "work");
    mkdirSync(work);
    writeFileSync(join(work, "notes.txt"), "kept\n");
    const scratch = join(top, "scratch");
    mkdirSync(scratch);
    const env = { HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, LANG: "C.UTF-8" };
    const now = "2026-12-24T12:00:00+00:00";
    await check({ top, home, work, scratch, options: { real, env, now, scratch, orch: ORCH } });
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
}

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
        ["item", "deferred without writing", true, true, false],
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
    // reproducible because Python's two runs print its time at two precisions, the second after the
    // first window, where only the second run's own window reads it as a time. `peek`'s second run
    // finds only the file the first run of `stash` left: the third copy was made Python's again.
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
      timeoutMs: 5000,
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
