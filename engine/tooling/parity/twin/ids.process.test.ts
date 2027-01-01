// #617 twin replay: the ids a call finds reach past what an answer shows. A process sees its cwd
// and its real folders past the links on the way. A run cut, crashed or handed over still printed
// what it printed. Each side's TMPDIR lasts from call to call, under a scratch folder that may hold
// an id. A file too big to scan leaves no call equal from then on. Each id a later call shows here
// is kept where no scan finds it, without its dashes, so only the rule under test can find it. A
// path is walked as a process walks it: a link is read before a later `..`, on any ancestor too.
// What the engine leaves before it hands a call over on a chain counts though Python then undoes it.
// An entry unread from the start leaves no call equal, though the first call removes it, in a copy
// or in a TMPDIR. A relative path is walked from the cwd as walked, as Python's `realpath` walks it:
// past 40 links, each link once, past a loop. A name not in UTF-8 is never read. Bytes stay bytes:
// a link's target, a name on a walked path and what a run prints are compared or walked as they are.
// A path is walked as each side's box sees it, in the copy a folder is bound from. A walk that fails
// other than for no link there, or an entry unread, leaves every verdict unknown, a deferred one
// too; a name over 255 bytes, or any name below one that is not there, is no link and no failure,
// and `..` past such a name leads back to where names are read.
// A link whose whole path the kernel refuses, though the shorter path a process is given reaches
// it, a file read short wherever its ids are scanned, an entry Python's second run leaves unread
// and a run cut at the cap on all it prints leave every verdict unknown too.

import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../process-timeout.fixture.ts";
import { bwrapWorks } from "./box.ts";
import { replay, type ReplayOptions } from "./replay.ts";

const [HERE, CONFIG] = [
  "1b4e28ba-2fa1-41d2-883f-0016d3cca427",
  "a8098c1a-f86e-41da-bd1a-00c04fd430c8",
];
const [SCRATCH, THERE] = [
  "d9428888-122b-41b6-b8f3-9d3d4d0b5f3e",
  "6fa459ea-ee8a-4ca4-894e-db77e160355e",
];
const [MID, GONE, HOP] = [
  "75abdfa1-b156-4c78-ad21-dab620322fdf",
  "0d3b5329-2753-4f06-828c-33cd481bb1fc",
  "685317f0-96f4-43be-bb16-25b390e14f77",
];
const [STATE, PSTASH, EDGE] = [
  "2c249d46-682d-4e36-b3aa-97f65f4e6367",
  "a2237465-3c20-4c3a-b4e0-39335745437e",
  "a64932d7-5fe9-4069-9607-143ec8a68142",
];
const [UP, SIBLING, ANCESTOR, LOST] = [
  "7f4cf153-ff16-4898-908d-9d2a6159c51a",
  "f71f6d09-8d67-4d87-a079-8fa771cd1370",
  "2a6acfce-136b-4e1d-a352-bbce121fb255",
  "c555af3e-8630-439c-929e-85662f9bb43b",
];
const [WIDE, DEEP, AGAIN, BYTE, SKILL, LOOP] = [
  "6c7729af-dcdd-4630-85bf-8a3aa4312521",
  "41c25ce8-f89b-4241-accd-6e28bede3077",
  "6cbe642d-d3ac-474c-a9f8-bb9725adf96c",
  "8eee608b-f819-43e7-af63-d512a702b45e",
  "bd209e3e-2b11-4101-896d-9f45e06447b7",
  "230567f9-b6f6-4f11-aae0-4483b6a8d324",
];
const [LINKED, FAILED] = [
  "ddb826e6-1216-4cfe-a641-97d3585e8099",
  "5127c577-b3d0-4a4b-bb4e-1c73d2fb5978",
];
const [LONG, SEED, BACK] = [
  "8ff1f447-e6c7-4544-8ecf-9402f41c9c8f",
  "d52dd62b-cef6-41ea-9a66-264049a9c157",
  "ca78c697-a64e-464a-a354-2392bfbd6701",
];
const [FAR, BIGID, BADID, ODD] = [
  "257fcb81-2a5d-4961-965e-d7df2bceace3",
  "8bbe9d60-f3bb-426f-ac80-f36f1f0edc61",
  "b39240ee-819a-42f0-9359-5a68aa56f258",
  "5abf3f97-e743-4487-adf3-9e9180d62fa5",
];
// The most bytes of one file the replay reads.
const CAP = 256 * 2 ** 20;
// Over the scan's cap and V8's longest string, as a hole that costs no disk.
const BIG = 600 * 2 ** 20;
// Python, run only when handed off, shows the id after `_` in its cwd, its config folder or the
// folder after `=` in its argument past the links, in the first link's target for `hop` and on the
// way to its config folder for `cfg`, or in the name of a link beside its state folder for `st`. It keeps a new id and shows it before
// it hangs for `hush`, writes `BIG` bytes for `big` and `flip` and none for `half`, keeps `PSTASH`
// in its TMPDIR for `pstash` and `EDGE` at the end of a file of exactly `CAP` bytes there for
// `edge`, shows them for `punstash` and `tail`, writes one byte over `CAP` there for `pover`, and
// for `pagain` on its second run only. For `tid`, `cid`, `tbig` and `cbig` it removes what the
// engine left in its TMPDIR (`t`) or config folder (`c`), keeping a `tid` or `cid` id without its
// dashes. It shows the id at the start of a config file and removes it for `drop` or empties it
// for `shrink`, the file named `bad` and 0xFF for `drop bad`. For `both` it writes a file named
// U+FFFD and one named 0xFF that holds `ODD`, which `odd` shows. It makes a config link to the byte
// 0xFF for `lnk` and a config file named 126 times é and 0xFF for `long`, and prints the byte 0xFF
// for `raw` and é for `uni`. It makes a config link `link` to the folder after `=` for `mkl` and
// `mkp`, and shows the id after `target_` where the path after `=` leads, or else a new one, for
// `ate`. For `rnda` it prints its time, at 6 decimals on the third copy and at 5 elsewhere, and
// there also writes `ODD` in a config file named 0xFF, or in its TMPDIR for `rnda tmp`; for
// `flood` it prints one byte over 256 MiB, on stderr for `flood err`, and split between stdout and
// stderr for `flood both`.
// For `keep` it keeps `PSTASH` in the config file `kept-id`.
// It shows a new id for any other command but `noop`, `same`, `stash`, `tover`, `thuge`, `tlock`,
// `tname`, `trm` and `mke`.
const PYTHON = `import os, sys, time, uuid
if os.environ.get("_AO_HANDED_OFF") != "1":
    sys.exit("not handed off")
command, *rest = sys.argv[1:]
if rest == ["--now"]:
    sys.exit(f"orch.py {command}: error: unrecognized arguments: --now")
home = os.path.expanduser("~/.config/agent-orchestration/")
fresh = str(uuid.uuid4())
if command == "hush":
    open(home + "kept", "w").write(fresh.replace("-", ""))
    print(fresh, flush=True)
    time.sleep(30)
elif command == "here":
    print(os.getcwd().rsplit("_", 1)[1].split("/")[0])
elif command == "real":
    print(os.path.realpath(home).rsplit("_", 1)[1])
elif command == "at":
    print(os.path.realpath(rest[0].split("=", 1)[1]).rsplit("_", 1)[1].split("/")[0])
elif command == "hop":
    print(os.readlink(rest[0].split("=", 1)[1]).rsplit("_", 1)[1])
elif command == "cfg":
    path = home.rstrip("/")
    while not os.path.islink(path):
        path = os.path.dirname(path)
    print(os.readlink(path).rsplit("_", 1)[1])
elif command == "st":
    state = os.path.expanduser("~/.local/state")
    print([name for name in os.listdir(state) if "_" in name][0].rsplit("_", 1)[1])
elif command in ("pstash", "edge"):
    with open(os.environ["TMPDIR"] + "/" + command, "wb") as out:
        out.truncate(0 if command == "pstash" else ${CAP} - 36)
        out.seek(0, 2)
        out.write(b"${PSTASH}" if command == "pstash" else b"${EDGE}")
    print(command)
elif command == "pover" or command == "pagain" and os.environ["TMPDIR"].endswith("again.tmp"):
    open(os.environ["TMPDIR"] + "/" + command, "wb").truncate(${CAP} + 1)
    print(command)
elif command in ("tid", "cid", "tbig", "cbig"):
    left = (os.environ["TMPDIR"] + "/" if command[0] == "t" else home) + command
    if os.path.exists(left):
        if command.endswith("id"):
            open(home + "kept", "w").write(open(left).read().replace("-", ""))
        os.remove(left)
    print(command)
elif command in ("drop", "shrink"):
    path = home.encode() + (b"bad\\xff" if rest[0] == "bad" else rest[0].encode())
    print(open(path, "rb").read(36).decode())
    os.remove(path) if command == "drop" else os.truncate(path, 0)
elif command == "both":
    open(home + "\\ufffd", "w").write("a")
    open(home.encode() + b"\\xff", "w").write("${ODD}")
    print(command)
elif command == "odd":
    print("${ODD}")
elif command == "lnk":
    os.symlink(b"\\xff", home.encode() + b"lnk")
    print(command)
elif command == "long":
    open(home.encode() + "é".encode() * 126 + b"\\xff", "w")
    print(command)
elif command in ("mkl", "mkp"):
    os.symlink(rest[0].split("=", 1)[1], home + "link")
    print(command)
elif command == "rnda":
    again = os.environ["TMPDIR"].endswith("again.tmp")
    if again:
        where = (os.environ["TMPDIR"] + "/").encode() if rest == ["tmp"] else home.encode()
        open(where + b"\\xff", "w").write("${ODD}")
    print("%.*f" % (6 if again else 5, time.time()))
elif command == "keep":
    open(home + "kept-id", "w").write("${PSTASH}")
    print(command)
elif command == "flood":
    half = 128 * 2**20
    for out, size in [(sys.stdout, half + 1), (sys.stderr, half)] if rest == ["both"] else [
        (sys.stderr if rest == ["err"] else sys.stdout, 2 * half + 1)]:
        out.buffer.write(b"x" * size)
        out.flush()
elif command == "ate":
    real = os.path.realpath(rest[0].split("=", 1)[1])
    print(real.rsplit("_", 1)[1] if os.path.basename(real).startswith("target_") else fresh)
elif command == "raw":
    sys.stdout.buffer.write(b"\\xff\\n")
elif command == "uni":
    print("é")
elif command in ("punstash", "tail"):
    print("${PSTASH}" if command == "punstash" else "${EDGE}")
elif command in ("big", "half", "flip"):
    with open(home + "big.bin", "wb") as out:
        out.truncate(0 if command == "half" else ${BIG})
elif command in ("same", "stash", "tover", "thuge", "pagain", "tlock", "tname", "trm", "mke"):
    print(command)
elif command != "noop":
    print(fresh)
`;
// Its engine keeps a new id and shows it on stderr before it crashes for `crash`, or on stdout
// before it hands `defer` over, shows the id it kept for `kept`, keeps a new one in its TMPDIR for
// `stash` and shows it for `unstash`, shows the id after `scratch_` in its TMPDIR, writes `BIG`
// bytes for `big` and `half` and none for `flip`, one byte over `CAP` in its TMPDIR for `tover`,
// removed for `trm`, and 3 GiB for `thuge`, a file it cannot read for `tlock` and one whose name is
// not UTF-8 for `tname`. It removes or empties the config file `drop` or `shrink` names, and
// writes only the file named U+FFFD for `both`. It makes a config link to U+FFFD for `lnk`, and
// prints U+FFFD for `raw` and é for `uni`. It makes a config link `link` as Python does for `mkl`,
// and for `mke`, where Python makes none; for `mkp` it makes none. It prints its time at 6 decimals
// for `rnda`. It keeps a new id in the config file `kept-id` for `keep` and shows it for `seen`.
// It leaves a new id (`tid`, `cid`) or one byte over `CAP` (`tbig`, `cbig`) in its TMPDIR or config
// folder and hands those over, hands `noop` over, and shows a new id for the rest.
const ENGINE = `import { randomUUID } from "node:crypto";
import { readFileSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
const [command, arg] = JSON.parse(process.argv[2]);
const home = process.env.HOME + "/.config/agent-orchestration/";
const answer = (stdout) => ({ deferred: false, exit: 0, stdout, stderr: "" });
const id = randomUUID();
const stashed = process.env.TMPDIR + "/stashed-id";
if (command === "crash") {
  writeFileSync(home + "kept", id.replaceAll("-", ""));
  process.stderr.write(id + "\\n");
  process.exit(1);
}
if (command === "stash") writeFileSync(stashed, id);
if (command === "big" || command === "half") truncateSync((writeFileSync(home + "big.bin", ""), home + "big.bin"), ${BIG});
if (command === "flip") writeFileSync(home + "big.bin", "");
const at = (command[0] === "c" ? home : process.env.TMPDIR + "/") + command;
const over = { tover: ${CAP} + 1, thuge: 3 * 2 ** 30, tbig: ${CAP} + 1, cbig: ${CAP} + 1 }[command];
if (over !== undefined) truncateSync((writeFileSync(at, ""), at), over);
if (command === "tid" || command === "cid") writeFileSync(at, id);
if (command === "tlock") writeFileSync(at, "", { mode: 0 });
if (command === "trm") unlinkSync(process.env.TMPDIR + "/tover");
if (command === "tname") writeFileSync(Buffer.from(at + "\xff", "latin1"), "");
if (command === "defer") writeFileSync(home + "kept", id.replaceAll("-", ""));
if (command === "keep") writeFileSync(home + "kept-id", id);
const file = Buffer.from(home + (arg === "bad" ? "bad\xff" : arg), "latin1");
if (command === "drop") unlinkSync(file);
if (command === "shrink") truncateSync(file, 0);
if (command === "both") writeFileSync(home + "\ufffd", "a");
if (command === "lnk") symlinkSync("\ufffd", home + "lnk");
if (command === "mkl" || command === "mke") symlinkSync(arg.slice(arg.indexOf("=") + 1), home + "link");
const shown = {
  kept: () => readFileSync(home + "kept", "utf8").replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-") + "\\n",
  unstash: () => readFileSync(stashed, "utf8") + "\\n",
  scratch: () => /scratch_([^/]+)/.exec(process.env.TMPDIR)[1] + "\\n",
  same: () => "same\\n",
  stash: () => "stash\\n",
  pstash: () => "pstash\\n",
  pover: () => "pover\\n",
  edge: () => "edge\\n",
  tover: () => "tover\\n",
  thuge: () => "thuge\\n",
  tlock: () => "tlock\\n",
  tname: () => "tname\\n",
  trm: () => "trm\\n",
  both: () => "both\\n",
  lnk: () => "lnk\\n",
  mkl: () => "mkl\\n",
  mkp: () => "mkp\\n",
  mke: () => "mke\\n",
  rnda: () => (Date.now() / 1000).toFixed(6) + "\\n",
  keep: () => "keep\\n",
  seen: () => readFileSync(home + "kept-id", "utf8") + "\\n",
  long: () => "long\\n",
  raw: () => "\ufffd\\n",
  uni: () => "é\\n",
  big: () => "",
  half: () => "",
  flip: () => "",
};
const handed = { deferred: true, exit: null, stdout: command === "defer" ? id + "\\n" : "", stderr: "" };
const out = ["noop", "defer", "tid", "cid", "tbig", "cbig"].includes(command) ? handed : answer(shown[command]?.() ?? id + "\\n");
process.stdout.write(JSON.stringify(out));
`;
// A native binary that keeps a new id and shows it, then exits 97 for `loud` or hangs for `slow`,
// shows the id it kept for `kept`, shows the id at the start of `big.bin` in its copy of the skill
// folder and removes it, and a name 0xFF beside it, for `skill`, and hands the rest over.
const NATIVE = `#!${process.execPath}
const { randomUUID } = require("node:crypto");
const { openSync, readFileSync, readSync, rmSync, unlinkSync, writeFileSync } = require("node:fs");
const [command] = process.argv.slice(2);
const home = process.env.HOME + "/.config/agent-orchestration/";
if (command === "loud" || command === "slow") {
  const id = randomUUID();
  writeFileSync(home + "kept", id.replaceAll("-", ""));
  process.stdout.write(id + "\\n");
  if (command === "slow") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
} else if (command === "kept") {
  process.stdout.write(readFileSync(home + "kept", "utf8").replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-") + "\\n");
  process.exit(0);
} else if (command === "skill") {
  const file = process.env.AO_PYTHON_CLI.replace(/scripts\\/orch\\.py$/, "big.bin");
  const bytes = Buffer.alloc(36);
  readSync(openSync(file, "r"), bytes, 0, 36, 0);
  unlinkSync(file);
  rmSync(Buffer.from(file.replace(/big\\.bin$/, "\\xff"), "latin1"), { force: true });
  process.stdout.write(bytes.toString() + "\\n");
  process.exit(0);
}
process.exit(97);
`;

/** `check` over a fake home with a work folder and the fixtures above, Python's in a skill folder;
 *  removed afterwards. Nothing without a working bwrap, which the replay's own tests cover. */
function inFakeHome(check: (options: ReplayOptions, top: string, work: string) => void): void {
  if (!bwrapWorks()) return;
  const top = mkdtempSync(join(tmpdir(), "ao-twin-ids-"));
  try {
    const home = join(top, "home");
    const real = {
      config: join(home, ".config", "agent-orchestration"),
      state: join(home, ".local", "state", "agent-orchestration"),
    };
    const [orch, engine, work] = [
      join(top, "skill", "scripts", "orch.py"),
      join(top, "e.mjs"),
      join(top, "work"),
    ];
    for (const folder of [real.config, real.state, dirname(orch), work])
      mkdirSync(folder, { recursive: true });
    writeFileSync(orch, PYTHON);
    writeFileSync(engine, ENGINE);
    const scratch = join(top, "scratch");
    mkdirSync(scratch);
    const env = { HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, LANG: "C.UTF-8" };
    const now = "2026-12-24T12:00:00+00:00";
    const engineSide = [process.execPath, engine];
    // Wide enough that a loaded runner does not turn a call into a divergence; `slow` hangs 30 s.
    check(
      { real, env, now, scratch, orch, engine: engineSide, timeoutMs: 10_000 }, // timeout-contract: cut off the 30-second slow and hush fixtures
      top,
      work,
    );
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
}

/** The verdict of each of `lines`, a call each in `cwd`. */
const verdicts = (options: ReplayOptions, cwd: string, lines: string[], chain: boolean) =>
  replay(
    lines.map((line) => ({ argv: line.split(" "), cwd })),
    { ...options, chain },
  ).map((row) => `${row.command} ${row.verdict}`);

const turn = (chain: boolean) =>
  chain ? "noop equal on Python's turn" : "noop deferred without writing";

void test("an id where a link to the cwd or the config folder leads is found", () =>
  inFakeHome((options, top) => {
    const cwd = join(top, "w");
    mkdirSync(join(top, `w_${HERE}`));
    symlinkSync(`w_${HERE}`, cwd);
    const config = options.real.config;
    renameSync(config, join(dirname(config), `ao_${CONFIG}`));
    symlinkSync(`ao_${CONFIG}`, config);
    mkdirSync(join(top, `v_${THERE}`));
    symlinkSync(`v_${THERE}`, join(top, "v"));
    const lines = ["here", "noop", "real", "noop", `at --to=${join(top, "v")}`];
    // Python shows the id past the link, the engine a new one, with a chain and without.
    for (const chain of [false, true])
      assert.deepEqual(verdicts(options, cwd, lines, chain), [
        "here diverged",
        turn(chain),
        "real diverged",
        turn(chain),
        "at diverged",
      ]);
  }));

void test("an id on a link's way, in a dangling link or in a given real folder's name is found", () =>
  inFakeHome((options, top, work) => {
    mkdirSync(join(top, `v_${THERE}`));
    symlinkSync(`v_${THERE}`, join(top, `m_${MID}`));
    symlinkSync(`m_${MID}`, join(top, "v2"));
    symlinkSync(`gone_${GONE}`, join(top, "d"));
    symlinkSync("loop", join(top, "loop"));
    const config = options.real.config;
    renameSync(config, join(dirname(config), `ao_${CONFIG}`));
    symlinkSync(`ao_${CONFIG}`, join(dirname(config), `c_${HOP}`));
    symlinkSync(`c_${HOP}`, config);
    // The state folder is given as a link named after an id, which the boxes never name.
    const state = join(dirname(options.real.state), `st_${STATE}`);
    symlinkSync(options.real.state, state);
    const given = { ...options, real: { ...options.real, state } };
    const lines = [
      `hop --to=${join(top, "v2")}`,
      "noop",
      `hop --to=${join(top, "d")}`,
      "noop",
      "cfg",
      "noop",
      "st",
      "noop",
      `hop --to=${join(top, "loop")}`,
    ];
    // Python shows the id a link on the way names, or the given state folder's, the engine a new one;
    // a link to itself is read once.
    for (const chain of [false, true])
      assert.deepEqual(verdicts(given, work, lines, chain), [
        "hop diverged",
        turn(chain),
        "hop diverged",
        turn(chain),
        "cfg diverged",
        turn(chain),
        "st diverged",
        turn(chain),
        "hop diverged",
      ]);
    // A cwd in a folder a link leads to: the process sees it past the link.
    mkdirSync(join(top, `w_${HERE}`, "sub"), { recursive: true });
    symlinkSync(`w_${HERE}`, join(top, "w"));
    assert.deepEqual(verdicts(given, join(top, "w", "sub"), ["here"], false), ["here diverged"]);
  }));

void test("a link before a `..`, on an ancestor, past the real cwd or dangling there is read", () =>
  inFakeHome((options, top, work) => {
    // The cwd and an argument lead through a link to `x/y_<UP>/sub` and then up from it.
    mkdirSync(join(top, "x", `y_${UP}`, "sub"), { recursive: true });
    symlinkSync(join(top, "x", `y_${UP}`, "sub"), join(top, "alias"));
    symlinkSync("..", join(top, "x", `y_${UP}`, "sub", "link"));
    // From a linked cwd, `..` leaves the folder the link leads to, beside a link to an id.
    mkdirSync(join(top, "deep", "dir"), { recursive: true });
    symlinkSync(join(top, "deep", "dir"), join(top, "linked"));
    symlinkSync(`target_${SIBLING}`, join(top, "deep", "sibling"));
    // The config folder sits under two links, and an argument under a dangling one.
    const config = dirname(options.real.config);
    renameSync(config, join(dirname(config), "real_cfg"));
    symlinkSync("real_cfg", join(dirname(config), `mid_${ANCESTOR}`));
    symlinkSync(`mid_${ANCESTOR}`, config);
    symlinkSync(`gone_${LOST}`, join(top, "d2"));
    const calls: [string, string][] = [
      [join(top, "alias", "link"), "here"],
      [work, "noop"],
      [work, `at --to=${join(top, "alias", "link")}`],
      [work, "noop"],
      [join(top, "linked"), "at --to=../sibling"],
      [work, "noop"],
      [work, "cfg"],
      [work, "noop"],
      [work, `at --to=${join(top, "d2", "sub")}`],
    ];
    // Python shows the id such a walk passes, the engine a new one, with a chain and without.
    for (const chain of [false, true]) {
      const rows = replay(
        calls.map(([cwd, line]) => ({ argv: line.split(" "), cwd })),
        { ...options, chain },
      );
      assert.deepEqual(
        rows.map((row) => `${row.command} ${row.verdict}`),
        ["here", "at", "at", "cfg", "at"].flatMap((command, at) => [
          ...(at > 0 ? [turn(chain)] : []),
          `${command} diverged`,
        ]),
      );
    }
  }));

void test("a relative argument is walked from the cwd as walked, past 40 links in all", () =>
  inFakeHome((options, top) => {
    // The cwd leads through 15 links and the argument from there through 30 more: 45 in all. No
    // path the kernel resolves whole passes 20 links: a lookup it retries counts its links again,
    // so on a busy host one of 21 to 40 links fails now and then.
    mkdirSync(join(top, "cw", `target_${FAR}`), { recursive: true });
    for (let at = 1; at <= 15; at++)
      symlinkSync(at < 15 ? `c${at + 1}` : "cw", join(top, `c${at}`));
    for (let at = 1; at <= 30; at++)
      symlinkSync(at < 30 ? `a${at + 1}` : `target_${FAR}`, join(top, "cw", `a${at}`));
    for (const chain of [false, true])
      assert.deepEqual(verdicts(options, join(top, "c1"), ["at --to=a1"], chain), ["at diverged"]);
  }));

void test("a walk goes as far as Python's realpath: past 40 links, each link once, and on bytes", () =>
  inFakeHome((options, top, work) => {
    // An argument through exactly 40 links, the most the kernel follows, then a name below where
    // they lead: the kernel refuses that path whole (41 links), retried or not.
    mkdirSync(join(top, "nd"));
    for (let at = 1; at <= 40; at++)
      symlinkSync(at < 40 ? `n${at + 1}` : "nd", join(top, `n${at}`));
    symlinkSync(`target_${WIDE}`, join(top, "nd", "x"));
    // An argument through 45 links, which the kernel refuses and Python's realpath follows.
    for (let at = 1; at <= 45; at++)
      symlinkSync(at < 45 ? `m${at + 1}` : `target_${DEEP}`, join(top, `m${at}`));
    // A link passed twice on one path in a folder named in UTF-8 past ASCII, then `..` from where
    // it led; a loop, which Python's realpath leaves as it stands; a target not in UTF-8.
    mkdirSync(join(top, "dé", "ld", "in"), { recursive: true });
    symlinkSync("ld/in", join(top, "dé", "l"));
    symlinkSync(`target_${AGAIN}`, join(top, "dé", "ld", "x"));
    symlinkSync("lb", join(top, "la"));
    symlinkSync("la", join(top, "lb"));
    symlinkSync(`target_${LOOP}`, join(top, "z"));
    mkdirSync(Buffer.from(join(top, "x\xff"), "latin1"));
    symlinkSync(`target_${BYTE}`, Buffer.from(join(top, "x\xff", "y"), "latin1"));
    symlinkSync(Buffer.from("x\xff/y", "latin1"), join(top, "nl"));
    const calls: [string, string][] = [
      [work, `at --to=${top}/n1/x`],
      [work, "noop"],
      [work, `at --to=${join(top, "m1")}`],
      [work, "noop"],
      [work, `at --to=${top}/dé/l/../../l/../x`],
      [work, "noop"],
      [work, `at --to=${top}/la/../z`],
      [work, "noop"],
      [work, `at --to=${join(top, "nl")}`],
    ];
    // Python shows the id at the walk's end, the engine a new one, with a chain and without.
    for (const chain of [false, true]) {
      const rows = replay(
        calls.map(([cwd, line]) => ({ argv: line.split(" "), cwd })),
        { ...options, chain },
      );
      assert.deepEqual(
        rows.map((row) => `${row.command} ${row.verdict}`),
        ["at", "at", "at", "at", "at"].flatMap((command, at) => [
          ...(at > 0 ? [turn(chain)] : []),
          `${command} diverged`,
        ]),
      );
    }
  }));

void test("a link's target, a name too long once made up and what a run prints count as bytes", () =>
  inFakeHome((options, top, work) => {
    // A config link to the byte 0xFF where the engine's leads to U+FFFD; a file named 126 times é
    // and 0xFF, 253 bytes.
    for (const chain of [false, true]) {
      assert.deepEqual(verdicts(options, work, ["lnk"], chain), ["lnk diverged"]);
      assert.deepEqual(verdicts(options, work, ["long", "same"], chain), [
        "long diverged",
        "same diverged",
      ]);
    }
    // Python prints the byte 0xFF where the engine prints U+FFFD; both print é. A cwd named with é
    // still runs.
    assert.deepEqual(verdicts(options, work, ["raw", "uni"], false), [
      "raw diverged",
      "uni answered equal",
    ]);
    mkdirSync(join(top, "wé"));
    assert.deepEqual(verdicts(options, join(top, "wé"), ["same"], false), ["same answered equal"]);
  }));

void test("on a chain an id a run printed counts though the run gave no answer", () =>
  inFakeHome((options, top, work) => {
    const native = join(top, "native.cjs");
    writeFileSync(native, NATIVE);
    chmodSync(native, 0o755);
    // The engine crashes after it shows an id on stderr, or shows one and hands the call over; the
    // binary shows one and exits 97, or is cut at the time limit; Python, on its turn on the
    // engine's copy, shows one and is cut. A later call where the engine shows that id and Python
    // a new one differs.
    const runs: [ReplayOptions, string[], string][] = [
      [options, ["crash", "noop", "kept"], "crash diverged"],
      [options, ["defer", "noop", "kept"], "defer deferred but wrote"],
      [{ ...options, native }, ["loud", "noop", "kept"], "loud diverged"],
      [{ ...options, native }, ["slow", "noop", "kept"], "slow diverged"],
    ];
    for (const [given, lines, first] of runs)
      assert.deepEqual(verdicts(given, work, lines, true), [first, turn(true), "kept diverged"]);
    assert.deepEqual(verdicts(options, work, ["noop", "hush", "kept"], true), [
      "noop deferred without writing",
      "hush diverged",
      "kept diverged",
    ]);
  }));

void test("an id a side kept in its TMPDIR, or in the scratch folder's name, is found", () =>
  inFakeHome((options, top, work) => {
    for (const chain of [false, true])
      assert.deepEqual(verdicts(options, work, ["stash", "noop", "unstash"], chain), [
        "stash answered equal",
        turn(chain),
        "unstash diverged",
      ]);
    // Only Python's TMPDIR holds the id the next call shows.
    for (const chain of [false, true])
      assert.deepEqual(verdicts(options, work, ["pstash", "noop", "punstash"], chain), [
        "pstash answered equal",
        turn(chain),
        "punstash diverged",
      ]);
    const scratch = join(top, `scratch_${SCRATCH}`);
    mkdirSync(scratch);
    assert.deepEqual(verdicts({ ...options, scratch }, work, ["scratch"], false), [
      "scratch diverged",
    ]);
  }));

void test("a file too big to scan leaves no call equal from then on, from the start too", () =>
  inFakeHome((options, _top, work) => {
    // Both sides write the same bytes, so only the file the scan could not read sets them apart.
    assert.deepEqual(verdicts(options, work, ["same", "big", "same", "same"], false), [
      "same answered equal",
      "big diverged",
      "same diverged",
      "same diverged",
    ]);
    // One side writes no bytes where the other writes `BIG`: the comparison would read both.
    for (const command of ["half", "flip"])
      assert.deepEqual(verdicts(options, work, [command], false), [`${command} diverged`]);
    const big = join(options.real.config, "big.bin");
    writeFileSync(big, "");
    truncateSync(big, BIG);
    assert.deepEqual(verdicts(options, work, ["same", "same"], true), [
      "same diverged",
      "same diverged",
    ]);
  }));

void test("a file over the cap in a TMPDIR leaves that call and every later one uncompared", () =>
  inFakeHome((options, _top, work) => {
    // One byte over the cap where nothing compares: that call already diverges, none is run again.
    const rows = replay(
      ["tover", "same"].map((line) => ({ argv: [line], cwd: work })),
      options,
    );
    assert.deepEqual(
      rows.map((row) => [row.command, row.verdict, row.reran]),
      [
        ["tover", "diverged", false],
        ["same", "diverged", false],
      ],
    );
    // Removed again, it may have held an id a later call shows.
    assert.deepEqual(verdicts(options, work, ["tover", "trm", "same"], false), [
      "tover diverged",
      "trm diverged",
      "same diverged",
    ]);
    // In Python's TMPDIR, and in the one only its second run uses.
    assert.deepEqual(verdicts(options, work, ["pover"], false), ["pover diverged"]);
    assert.deepEqual(verdicts(options, work, ["pagain", "same", "same"], false), [
      "pagain diverged",
      "same diverged",
      "same diverged",
    ]);
    // Over 2 GiB, more than one read can hold: the call diverges and names the file.
    const [huge] = replay([{ argv: ["thuge"], cwd: work }], options);
    assert.deepEqual(
      [huge?.verdict, huge?.differences],
      ["diverged", [{ where: "tree", path: "thuge", what: "content" }]],
    );
  }));

void test("an entry a TMPDIR snapshot cannot read leaves that call and every later one uncompared", () =>
  inFakeHome((options, _top, work) => {
    // A file its owner cannot read, which root can; and a name that is not UTF-8.
    for (const command of process.getuid?.() === 0 ? ["tname"] : ["tlock", "tname"])
      assert.deepEqual(verdicts(options, work, [command, "same"], false), [
        `${command} diverged`,
        "same diverged",
      ]);
  }));

void test("on a chain what the engine left before it handed over counts though Python undid it", () =>
  inFakeHome((options, _top, work) => {
    // An id in its TMPDIR or its config folder, which Python keeps without dashes and removes.
    assert.deepEqual(verdicts(options, work, ["tid", "noop", "kept"], true), [
      "tid diverged",
      turn(true),
      "kept diverged",
    ]);
    assert.deepEqual(verdicts(options, work, ["cid", "noop", "kept"], true), [
      "cid deferred but wrote",
      turn(true),
      "kept diverged",
    ]);
    // One byte over the cap there, which Python removes.
    assert.deepEqual(verdicts(options, work, ["tbig", "same"], true), [
      "tbig diverged",
      "same diverged",
    ]);
    assert.deepEqual(verdicts(options, work, ["cbig", "same"], true), [
      "cbig deferred but wrote",
      "same diverged",
    ]);
  }));

void test("an entry unread from the start leaves no call equal, though the first call removes it", () =>
  inFakeHome((options, _top, work) => {
    // Over the cap, or named with a byte not in UTF-8; Python shows the id it holds, the engine a new
    // one, and both remove it or empty it.
    const big = join(options.real.config, "big.bin");
    const bad = Buffer.from(join(options.real.config, "bad\xff"), "latin1");
    const overCap = () => {
      writeFileSync(big, BIGID);
      truncateSync(big, CAP + 1);
    };
    const runs: [string, () => void][] = [
      ["drop big.bin", overCap],
      ["shrink big.bin", overCap],
      ["drop bad", () => writeFileSync(bad, BADID)],
    ];
    for (const [line, make] of runs) {
      make();
      for (const chain of [false, true])
        assert.deepEqual(verdicts(options, work, [line, "same"], chain), [
          `${line.split(" ")[0]} diverged`,
          "same diverged",
        ]);
      rmSync(big, { force: true });
      rmSync(bad, { force: true });
    }
  }));

void test("what the native engine's TMPDIR holds from the start counts, over the cap or not", () =>
  inFakeHome((options, top, work) => {
    const native = join(top, "native.cjs");
    writeFileSync(native, NATIVE);
    chmodSync(native, 0o755);
    // In the skill folder the engine's TMPDIR gets a copy of: an id, an id one byte over the cap,
    // or an id beside a name not in UTF-8, which leaves that copy of the folder unread until the
    // first call removes both.
    const big = join(top, "skill", "big.bin");
    const odd = Buffer.from(join(top, "skill", "\xff"), "latin1");
    for (const [size, beside] of [
      [36, false],
      [CAP + 1, false],
      [36, true],
    ] as const)
      for (const chain of [false, true]) {
        writeFileSync(big, SKILL);
        truncateSync(big, size);
        if (beside) writeFileSync(odd, "");
        assert.deepEqual(verdicts({ ...options, native }, work, ["skill"], chain), [
          "skill diverged",
        ]);
      }
    rmSync(big);
    rmSync(odd);
  }));

void test("a name not in UTF-8 beside U+FFFD, which a lossy reading gives it, is never read", () =>
  inFakeHome((options, _top, work) => {
    // Python writes both, the engine the one named U+FFFD; Python then shows the other's id.
    for (const chain of [false, true])
      assert.deepEqual(verdicts(options, work, ["both", "odd"], chain), [
        "both diverged",
        "odd diverged",
      ]);
  }));

void test("a file of exactly the cap is read, and an id at its end found", () =>
  inFakeHome((options, _top, work) => {
    // In Python's TMPDIR, which nothing compares: a later call that shows the id differs.
    assert.deepEqual(verdicts(options, work, ["edge", "same", "tail"], false), [
      "edge answered equal",
      "same answered equal",
      "tail diverged",
    ]);
  }));

void test("an entry unread leaves a deferred call unknown, though the engine's copy looks the same", () =>
  inFakeHome((options, _top, work) => {
    // A config name not in UTF-8 leaves the config folder unread; the engine then writes in it and
    // hands the call over.
    writeFileSync(Buffer.from(join(options.real.config, "bad\xff"), "latin1"), "");
    for (const chain of [false, true])
      assert.deepEqual(verdicts(options, work, ["noop", "cid"], chain), [
        "noop diverged",
        "cid diverged",
      ]);
  }));

void test("a path is walked in the copy the box binds, as the calls before left it", () =>
  inFakeHome((options, top, work) => {
    // The first call links the config folder to a folder outside it, as both sides do; the last
    // names the id there through that link, which the real config folder never holds.
    mkdirSync(join(top, "ext"));
    symlinkSync(`target_${LINKED}`, join(top, "ext", "x"));
    const lines = [`mkl --to=${join(top, "ext")}`, "noop", `at --to=${options.real.config}/link/x`];
    for (const chain of [false, true])
      assert.deepEqual(verdicts(options, work, lines, chain), [
        "mkl answered equal",
        turn(chain),
        "at diverged",
      ]);
  }));

void test("a walk whose read fails other than for no link there leaves the call unknown", () =>
  inFakeHome((options, top, work) => {
    // `start` leads to `middle`, which leads to the id; each read of `middle` the replay makes fails,
    // as a lookup may on a busy host, while the boxed run reads it.
    symlinkSync("middle", join(top, "start"));
    symlinkSync(`target_${FAILED}`, join(top, "middle"));
    const fs = process.getBuiltinModule("node:fs");
    const read = fs.readlinkSync;
    fs.readlinkSync = ((path: Parameters<typeof read>[0], how?: Parameters<typeof read>[1]) => {
      if (!String(path).endsWith("/middle")) return read(path, how);
      throw Object.assign(new Error("ELOOP"), { code: "ELOOP" });
    }) as typeof read;
    syncBuiltinESMExports();
    try {
      for (const chain of [false, true])
        assert.deepEqual(verdicts(options, work, [`at --to=${join(top, "start")}`], chain), [
          "at diverged",
        ]);
    } finally {
      fs.readlinkSync = read;
      syncBuiltinESMExports();
    }
  }));

void test("a path is walked in each side's copy, as the calls before left it there", () =>
  inFakeHome((options, top, work) => {
    // Only Python's run links the config folder for `mkp`, only the engine's for `mke`; on a chain
    // each copy keeps its own link, and Python runs every other call on the engine's copy.
    mkdirSync(join(top, "ext"));
    symlinkSync(`target_${LINKED}`, join(top, "ext", "x"));
    const [to, ate] = [`--to=${join(top, "ext")}`, `ate --to=${options.real.config}/link/x`];
    for (const chain of [false, true]) {
      assert.deepEqual(verdicts(options, work, [`mkp ${to}`, "noop", ate], chain), [
        "mkp diverged",
        turn(chain),
        "ate diverged",
      ]);
      // Without a chain the engine's copy is made Python's again, with no link, and both show a new id.
      assert.deepEqual(verdicts(options, work, [`mke ${to}`, ate], chain), [
        "mke diverged",
        chain ? "ate diverged" : "ate answered equal",
      ]);
    }
  }));

void test("a name over 255 bytes, or a long path below a name not there, is no link and no failure", () =>
  inFakeHome((options, top, work) => {
    // No entry has a name over 255 bytes, so none is below it. Nothing is below `a`, which is not
    // there, so the names below it, 4096 bytes of path in all, are not read.
    const deep = `${top}/${"a/".repeat((4000 - top.length) >> 1)}`;
    const lines = [
      `same --note=${"a".repeat(256)}`,
      `same --note=${"a".repeat(256)}/b`,
      `same --to=${deep}${"b".repeat(4096 - deep.length)}`,
    ];
    for (const chain of [false, true])
      assert.deepEqual(verdicts(options, work, lines, chain), [
        "same answered equal",
        chain ? "same equal on Python's turn" : "same answered equal",
        "same answered equal",
      ]);
  }));

void test("past a name not there, `..` leads back to where a link is read", () =>
  inFakeHome((options, _top, work) => {
    // Python's realpath keeps a name not there and walks on, so `..` leads back to the cwd.
    symlinkSync(`target_${BACK}`, join(work, "back"));
    for (const chain of [false, true])
      assert.deepEqual(verdicts(options, work, ["at --to=missing/../back"], chain), [
        "at diverged",
      ]);
  }));

/** A relative path of `size` bytes of folder names, each 250 bytes but the last. */
const folders = (size: number): string =>
  size > 251 ? `${"d".repeat(250)}/${folders(size - 251)}` : "d".repeat(size);

void test("a link the kernel refuses by its whole path, though the shorter path given reaches it, leaves the call unknown", () =>
  inFakeHome((options, _top, work) => {
    // Python reads each link by the relative path it is given, under 4096 bytes; the replay can
    // read it only by its whole path, which the kernel refuses from 4096 bytes on.
    const dir = join(work, folders(4064 - work.length - 1));
    mkdirSync(dir, { recursive: true });
    const names = [4095, 4096, 4097].map((size) => "l".repeat(size - dir.length - 1));
    const back = process.cwd();
    process.chdir(dir);
    for (const name of names) symlinkSync(`target_${LONG}`, name);
    process.chdir(back);
    try {
      for (const name of names)
        for (const chain of [false, true]) {
          const line = `hop --to=${join(dir.slice(work.length + 1), name)}`;
          assert.deepEqual(verdicts(options, work, [line], chain), ["hop diverged"]);
        }
    } finally {
      process.chdir(dir);
      for (const name of names) rmSync(name);
      process.chdir(back);
    }
  }));

void test("a walk that fails once, though a later walk of the same path reads it, leaves the call unknown", () =>
  inFakeHome((options, top) => {
    // The replay's first read of the cwd, in its own walk, fails; the walk of the cwd as a text
    // then reads it.
    const cwd = join(top, "middle");
    mkdirSync(cwd);
    const fs = process.getBuiltinModule("node:fs");
    const read = fs.readlinkSync;
    for (const chain of [false, true]) {
      let failed = false;
      fs.readlinkSync = ((path: Parameters<typeof read>[0], how?: Parameters<typeof read>[1]) => {
        if (failed || !String(path).endsWith("/middle")) return read(path, how);
        failed = true;
        throw Object.assign(new Error("ELOOP"), { code: "ELOOP" });
      }) as typeof read;
      syncBuiltinESMExports();
      try {
        assert.deepEqual(verdicts(options, cwd, ["same"], chain), ["same diverged"]);
      } finally {
        fs.readlinkSync = read;
        syncBuiltinESMExports();
      }
    }
  }));

// Where the scan for ids reads a file whose id a later call shows, against a new one on the other
// side: the file, the calls, the chains run, and the verdicts.
const SHORT: [string, string, string[], boolean[], string[]][] = [
  // Python shows the id `seed` holds from the start and removes it.
  ["at the start", "/python/config/seed", ["drop seed"], [false, true], ["drop diverged"]],
  [
    "after Python wrote it",
    "/python/config/kept-id",
    ["keep", "noop", "punstash"],
    [false, true],
    [],
  ],
  [
    "after the engine wrote it on a chain",
    "/engine/config/kept-id",
    ["keep", "noop", "seen"],
    [true],
    [],
  ],
  ["in Python's TMPDIR", "/pstash", ["pstash", "noop", "punstash"], [false, true], []],
  ["in the engine's TMPDIR", "/stashed-id", ["stash", "noop", "unstash"], [false, true], []],
  [
    "before the engine hands a call over",
    "/cid",
    ["cid", "noop", "kept"],
    [true],
    ["cid deferred but wrote"],
  ],
  [
    "in a TMPDIR before the engine hands a call over",
    "/tid",
    ["tid", "noop", "kept"],
    [true],
    ["tid diverged"],
  ],
];

for (const [where, file, lines, chains, first] of SHORT)
  void test(`a file read short when its ids are scanned ${where} leaves every call unknown`, () =>
    inFakeHome((options, _top, work) => {
      // The scan reads 5 bytes of `file`; the snapshots read it whole.
      writeFileSync(join(options.real.config, "seed"), SEED);
      const fs = process.getBuiltinModule("node:fs");
      const [open, read] = [fs.openSync, fs.readSync];
      let short = -1;
      fs.openSync = ((path: string, flags: string) => {
        const fd = open(path, flags);
        const scan = String(path).endsWith(file) && /\baddIds\b/u.test(new Error().stack ?? "");
        short = scan ? fd : fd === short ? -1 : short;
        return fd;
      }) as typeof open;
      fs.readSync = ((fd: number, bytes: Buffer, at: number, size: number, from: number) =>
        read(fd, bytes, at, fd === short ? 5 : size, from)) as typeof read;
      syncBuiltinESMExports();
      try {
        const [head] = lines;
        const want = [...(first.length > 0 ? first : [`${head} answered equal`])];
        for (const line of lines.slice(1)) want.push(`${line.split(" ")[0]} diverged`);
        for (const chain of chains) assert.deepEqual(verdicts(options, work, lines, chain), want);
      } finally {
        [fs.openSync, fs.readSync] = [open, read];
        syncBuiltinESMExports();
      }
    }));

void test("an entry Python's second run leaves unread leaves that call and every later one unknown", () =>
  inFakeHome((options, _top, work) => {
    // Only the second run, on the third copy, writes a file named 0xFF: in the config folder, which
    // leaves that folder unread there, so the run is unlike the first; or in its TMPDIR, which no
    // comparison reads, so only a time differs, which that run excuses. Either leaves every later
    // call unknown.
    for (const line of ["rnda", "rnda tmp"])
      for (const chain of [false, true])
        assert.deepEqual(verdicts(options, work, [line, "noop"], chain), [
          line === "rnda" ? "rnda diverged" : "rnda not reproducible",
          "noop diverged",
        ]);
  }));

void test("a run cut at the cap on all it prints leaves every later call unknown", () =>
  inFakeHome((options, _top, work) => {
    // Python prints one byte over the cap on stdout, on stderr, or on both, neither alone over
    // it: the cap holds for all a run prints, so its run is cut and what it printed past that is
    // not read. The cut takes longer than the usual limit on a busy host.
    for (const flood of ["flood", "flood err", "flood both"])
      for (const chain of [false, true])
        assert.deepEqual(
          verdicts(
            { ...options, timeoutMs: PROCESS_HANG_TIMEOUT_MS },
            work,
            [flood, "same"],
            chain,
          ),
          ["flood diverged", "same diverged"],
        );
  }));
