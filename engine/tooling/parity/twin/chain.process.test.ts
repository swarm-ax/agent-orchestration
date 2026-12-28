// #617 twin replay: a call that `--now` would keep from writing its ledger row writes it on both
// copies, and the rows compare, their random key in its 32-digit form still a difference. On a
// chain the engine's copy is never made Python's again: Python runs on it on every other call and
// after each call the engine hands over, so each engine reads what the other wrote. An id either
// side showed or wrote before keeps its value, so an engine that shows its own old id, a constant
// id or Python's where Python shows a new one differs. Each call reports the time spent so far by
// phase, and how many runs were cut.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import test from "node:test";

import { bwrapWorks } from "./box.ts";
import { replay, type Phase, type ReplayOptions } from "./replay.ts";

const ORCH = join(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");
const ASSETS = "version: 1\nupdated: 2026-11-20T09:00:00+00:00\npreferences: {}\nproviders: []\n";
// A Python side that runs only when told it was handed off. It adds a row, shows the rows, prints
// its time for `rand`, at 5 decimals and at 6 on the third copy, and hangs for `hang`. It keeps
// `PINNED` for `pin`, keeps a new id for `note` and `twist`, prints `STEADY` for `steady`, and a
// new id for the other commands that show one, after the id it is given for `pair`. It names a
// file or a folder by a new id after `_`, aims a link at one, or keeps one in a SQLite catalog, for
// `flag`, `dir`, `lnk` and `cat`, aims a link at the path it is given for `out`, and shows those ids
// alone. It shows the id after `_` in its argument, its `AO_TWIN_TAG` or its cwd for `arg`, `tag`
// and `here`.
const PINNED = "16fd2706-8baf-433b-82eb-8c7fada847da";
const CONSTANT = "3b241101-e2bb-4255-8caf-4136c566a962";
const STEADY = "c56a4180-65aa-42ec-a945-5fd21dec0538";
const OUTSIDE = "9a2f3c4d-1e5b-4a6c-9d7e-8f0a1b2c3d4e";
const [ARG, TAG] = ["0f8fad5b-d9cb-469f-a165-70867728950e", "7c9e6679-7425-40de-944b-e07fc1f90ae7"];
const HERE = "6ba7b810-9dad-41d1-80b4-00c04fd430c8";
const PYTHON = `import json, os, sqlite3, sys, time, uuid
if os.environ.get("_AO_HANDED_OFF") != "1":
    sys.exit("not handed off")
command, *rest = sys.argv[1:]
if rest == ["--now"]:
    sys.exit(f"orch.py {command}: error: unrecognized arguments: --now")
home = os.path.expanduser("~/.config/agent-orchestration/")
def add(name, row):
    with open(home + name, "a") as out:
        out.write(json.dumps(row, separators=(",", ":")) + "\\n")
fresh = str(uuid.uuid4())
if command in ("add", "later", "skew"):
    add("rows.jsonl", {"n": int(rest[0])})
    print("added")
elif command == "show":
    print(open(home + "rows.jsonl").read() if os.path.exists(home + "rows.jsonl") else "", end="")
elif command in ("rand", "note"):
    if command == "note":
        add("notes.jsonl", {"key": fresh})
    digits = 6 if os.environ["TMPDIR"].endswith("again.tmp") else 5
    print("%.*f" % (digits, time.time()))
elif command == "hang":
    time.sleep(30)
elif command in ("pin", "twist"):
    add("keys.jsonl" if command == "pin" else "notes.jsonl", {"key": "${PINNED}" if command == "pin" else fresh})
elif command == "pair":
    print(rest[0], fresh)
elif command in ("mixed", "const", "last"):
    print(fresh)
elif command == "foreign":
    print("<foreign id>")
elif command == "steady":
    print("${STEADY}")
elif command == "flag":
    open(home + "job_" + fresh + ".txt", "w").close()
elif command == "dir":
    os.mkdir(home + "d_" + fresh)
elif command in ("lnk", "out"):
    os.symlink("to_" + fresh if command == "lnk" else rest[0], home + command + ".lnk")
elif command == "cat":
    db = sqlite3.connect(home + "ids.catalog.sqlite")
    db.execute("create table t (id text)")
    db.execute("insert into t values (?)", (fresh,))
    db.commit()
    db.close()
elif command == "say":
    open(home + "said", "w").write(fresh.replace("-", ""))
    print("say_" + fresh.upper())
elif command == "said":
    print(uuid.UUID(open(home + "said").read()))
elif command == "flags":
    print(*[name[4:-4] for name in os.listdir(home) if name.startswith("job_")])
elif command == "dirs":
    print(*[name[2:] for name in os.listdir(home) if name.startswith("d_")])
elif command == "target":
    print(os.readlink(home + "lnk.lnk")[3:])
elif command == "cats":
    print(sqlite3.connect(home + "ids.catalog.sqlite").execute("select id from t").fetchone()[0])
elif command in ("arg", "tag", "here"):
    given = {"arg": rest and rest[0], "tag": os.environ.get("AO_TWIN_TAG", ""), "here": os.getcwd()}
    print(given[command].rsplit("_", 1)[1])
elif command in ("outside", "ownd", "kept", "keptm"):
    print(fresh)
`;
// Its engine adds the same rows, one field more for `skew` and `twist`, hands `later` and `hang`
// over, shows its own copy's rows, and prints its time at 6 decimals. For the id Python keeps it
// keeps a new one; where Python prints a new id it prints its own kept one (its folder's for
// `ownd`, the one it printed for `kept`, in mixed case for `mixed` and `keptm`), Python's
// `PINNED`, or one constant id, and a new id where Python prints `STEADY`. It
// names, aims and keeps its own by its own new ids, shows `OUTSIDE` for `outside`, and a new id
// where Python shows the id it was given.
const ENGINE = `import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
const [command, given] = JSON.parse(process.argv[2]);
const home = process.env.HOME + "/.config/agent-orchestration/";
const add = (name, row) => appendFileSync(home + name, JSON.stringify(row) + "\\n");
const kept = (name) => JSON.parse(readFileSync(home + name, "utf8").trim().split("\\n").at(-1)).key;
const answer = (stdout) => ({ deferred: false, exit: 0, stdout, stderr: "" });
const shown = {
  pair: () => given + " " + kept("keys.jsonl"),
  mixed: () => kept("keys.jsonl").slice(0, 8).toUpperCase() + kept("keys.jsonl").slice(8),
  foreign: () => "${PINNED}",
  const: () => "${CONSTANT}",
  steady: () => randomUUID(),
  last: () => kept("notes.jsonl"),
  flags: () => readdirSync(home).filter((name) => name.startsWith("job_")).map((name) => name.slice(4, -4)).join(" "),
  dirs: () => readdirSync(home).filter((name) => name.startsWith("d_")).map((name) => name.slice(2)).join(" "),
  target: () => readlinkSync(home + "lnk.lnk").slice(3),
  cats: () => new DatabaseSync(home + "ids.catalog.sqlite").prepare("select id from t").get().id,
  said: () => readFileSync(home + "said", "utf8").replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-"),
  ownd: () => readdirSync(home).find((name) => name.startsWith("d_")).slice(2),
  kept: () => shown.said(),
  keptm: () => shown.said().slice(0, 8).toUpperCase() + shown.said().slice(8),
  outside: () => "${OUTSIDE}",
  arg: () => randomUUID(),
  tag: () => randomUUID(),
  here: () => randomUUID(),
};
let out = { deferred: true, exit: null, stdout: "", stderr: "" };
if (command === "add" || command === "skew") {
  add("rows.jsonl", command === "skew" ? { n: Number(given), skewed: true } : { n: Number(given) });
  out = answer("added\\n");
} else if (command === "show") {
  const rows = home + "rows.jsonl";
  out = answer(existsSync(rows) ? readFileSync(rows, "utf8") : "");
} else if (command === "rand" || command === "note") {
  if (command === "note") add("notes.jsonl", { key: randomUUID() });
  out = answer((Date.now() / 1000).toFixed(6) + "\\n");
} else if (command === "pin" || command === "twist") {
  add(command === "pin" ? "keys.jsonl" : "notes.jsonl", { key: randomUUID(), twisted: command === "twist" || undefined });
  out = answer("");
} else if (["flag", "dir", "lnk", "out", "cat", "say"].includes(command)) {
  const id = randomUUID();
  if (command === "flag") writeFileSync(home + "job_" + id + ".txt", "");
  else if (command === "say") writeFileSync(home + "said", id.replaceAll("-", ""));
  else if (command === "dir") mkdirSync(home + "d_" + id);
  else if (command === "cat") {
    const db = new DatabaseSync(home + "ids.catalog.sqlite");
    db.exec("create table t (id text)");
    db.prepare("insert into t values (?)").run(id);
    db.close();
  } else symlinkSync(command === "lnk" ? "to_" + id : given, home + command + ".lnk");
  out = answer(command === "say" ? "say_" + id.toUpperCase() + "\\n" : "");
} else if (command in shown) out = answer(shown[command]() + "\\n");
process.stdout.write(JSON.stringify(out));
`;

/** `check` over a fake home with assets and a work folder, removed afterwards; nothing without a
 *  working bwrap, which the replay's own tests cover. */
function inFakeHome(check: (options: ReplayOptions, top: string, work: string) => void): void {
  if (!bwrapWorks()) return;
  const top = mkdtempSync(join(tmpdir(), "ao-twin-chain-"));
  try {
    const home = join(top, "home");
    const real = {
      config: join(home, ".config", "agent-orchestration"),
      state: join(home, ".local", "state", "agent-orchestration"),
    };
    mkdirSync(real.config, { recursive: true });
    mkdirSync(real.state, { recursive: true });
    writeFileSync(join(real.config, "assets.yaml"), ASSETS);
    const work = join(home, "work");
    mkdirSync(work);
    const scratch = join(top, "scratch");
    mkdirSync(scratch);
    const env = { HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, LANG: "C.UTF-8" };
    const now = "2026-12-24T12:00:00+00:00";
    check({ real, env, now, scratch, orch: ORCH }, top, work);
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
}

/** The verdict of each of `lines`, a call each in `work`, replayed with the fixtures above. */
function verdicts(
  options: ReplayOptions,
  top: string,
  work: string,
  lines: string[],
  chain: boolean,
) {
  const [orch, engine] = [join(top, "chain.py"), join(top, "chain.mjs")];
  writeFileSync(orch, PYTHON);
  writeFileSync(engine, ENGINE);
  const calls = lines.map((line) => ({ argv: line.split(" "), cwd: work }));
  const given = { ...options, orch, engine: [process.execPath, engine], chain };
  return replay(calls, given).map((row) => `${row.command} ${row.verdict}`);
}

void test("a ledger row that --now alone would skip is written on both copies and compared", () =>
  inFakeHome((options, _top, work) => {
    const argv = [
      "log",
      "--event",
      "complete",
      "--repo",
      "a/b",
      "--ref",
      "r1",
      "--role",
      "implementer",
    ];
    writeFileSync(join(options.real.config, "ledger.jsonl"), "");
    // The engine writes both rows itself, as it makes a fresh host's id (#1998). Each row repeats
    // Python's but for its random key, a 32-digit value that is no id, and the first call also
    // gives each side its own host id.
    const call = { argv: [...argv, "--outcome", "ok"], cwd: work };
    const rows = replay([call, call], options);
    assert.deepEqual(
      rows.map((row) => [row.command, row.verdict, row.pinned, row.wrote > 0]),
      [
        ["log", "diverged", true, true],
        ["log", "diverged", true, true],
      ],
    );
    const row = (path: string, line: number) => ({ where: "tree", path, what: "content", line });
    assert.deepEqual(
      rows.map(({ differences }) => differences),
      [[row("config/ledger.jsonl", 1), row("state/host-id", 1)], [row("config/ledger.jsonl", 2)]],
    );
  }));

void test("on a chain each engine reads what the other wrote, and a skewed row stays", () =>
  inFakeHome((options, top, work) => {
    const lines = ["add 1", "show", "later 2", "show", "add 3", "show", "skew 4", "show", "rand"];
    // Python adds row 2 on the engine's copy after the engine hands `later` over, and reads the
    // engine's rows on its turns. The skewed row stays in the engine's copy, so Python's next turn
    // reads it; without a chain the copy is made Python's again. Where only a time differs, shown
    // as Python's second run shows it, the call is not reproducible.
    assert.deepEqual(verdicts(options, top, work, lines, true), [
      "add answered equal",
      "show equal on Python's turn",
      "later deferred without writing",
      "show equal on Python's turn",
      "add answered equal",
      "show equal on Python's turn",
      "skew diverged",
      "show diverged",
      "rand not reproducible",
    ]);
    assert.deepEqual(verdicts(options, top, work, lines, false), [
      "add answered equal",
      "show answered equal",
      "later deferred without writing",
      "show answered equal",
      "add answered equal",
      "show answered equal",
      "skew diverged",
      "show answered equal",
      "rand not reproducible",
    ]);
  }));

void test("on a chain an id either side showed or kept before keeps its value on both", () =>
  inFakeHome((options, top, work) => {
    // Every other call is Python's turn, which shows nothing.
    const first = ["pin 1", `pair ${PINNED}`, "mixed", "foreign", "const", "const", "steady"];
    const lines = [...first, "steady", "note", "last", "twist", "last"];
    const calls = lines.flatMap((line) => [line, "noop"]);
    // Given Python's id, the engine shows it beside its own kept one where Python shows a new one;
    // its kept id differs in any case, and so does Python's id where Python shows none. A constant
    // id is new only the first time it shows, on stdout alone, on either side, and a kept id stays
    // one after a call that is not reproducible or that differs.
    const rows = ["pin answered equal", "pair diverged", "mixed diverged", "foreign diverged"];
    const steady = ["const diverged", "steady answered equal", "steady diverged"];
    const ends = ["note not reproducible", "last diverged", "twist diverged", "last diverged"];
    const expected = [...rows, "const answered equal", ...steady, ...ends];
    assert.deepEqual(
      verdicts(options, top, work, calls.slice(0, -1), true),
      expected.flatMap((row) => [row, "noop equal on Python's turn"]).slice(0, -1),
    );
  }));

void test("on a chain an id in a name, a link's target, a catalog or after `_` on stdout is found", () =>
  inFakeHome((options, top, work) => {
    // The link out of the copies leads to a file that holds an id: only following it finds that id.
    const outside = join(top, "outside.txt");
    writeFileSync(outside, `${OUTSIDE}\n`);
    const lines = [
      `out ${outside}`,
      "outside",
      "flag",
      "flags",
      "dir",
      "ownd",
      "dirs",
      "lnk",
      "target",
    ];
    const calls = [...lines, "cat", "cats", "say", "kept", "keptm", "said"]
      .flatMap((line) => [line, "noop"])
      .slice(0, -1);
    // Each side names a file or a folder after `_`, or aims a link, by its own new id, so the call
    // differs, and so does a later call that shows that id alone. A catalog compares by existence
    // and mode only, so the call that keeps an id there is equal; the one that shows it differs. In
    // the catalog's row the id comes right after its type byte, a `U`. `say` prints its id after `_`,
    // in upper case, and keeps it without dashes, where no scan finds it, for `said` to show. Where
    // Python shows a new id and the engine its own earlier one, from its folder's name (`ownd`) or
    // its stream (`kept`, and in mixed case `keptm`), before it showed that id anywhere else, only
    // the scan of the engine's side finds it.
    const rows = [
      "out answered equal",
      "outside answered equal",
      "flag diverged",
      "flags diverged",
    ];
    const links = ["lnk diverged", "target diverged", "cat answered equal", "cats diverged"];
    const said = ["say diverged", "kept diverged", "keptm diverged", "said diverged"];
    const expected = [...rows, "dir diverged", "ownd diverged", "dirs diverged", ...links, ...said];
    assert.deepEqual(
      verdicts(options, top, work, calls, true),
      expected.flatMap((row) => [row, "noop equal on Python's turn"]).slice(0, -1),
    );
  }));

void test("an id next to `_` in the call's argument, environment or cwd is found", () =>
  inFakeHome((options, top, work) => {
    const cwd = join(dirname(work), `w_${HERE}`);
    mkdirSync(cwd);
    const env = { ...options.env, AO_TWIN_TAG: `x_${TAG}` };
    // Python shows the id it was given, the engine a new one; without a chain too.
    assert.deepEqual(
      verdicts({ ...options, env }, top, cwd, [`arg job_${ARG}`, "tag", "here"], false),
      ["arg diverged", "tag diverged", "here diverged"],
    );
  }));

void test("each call reports how many are done, the time spent so far by phase, and runs cut", (t) =>
  inFakeHome((options, top, work) => {
    const [orch, engine] = [join(top, "chain.py"), join(top, "chain.mjs")];
    writeFileSync(orch, PYTHON);
    writeFileSync(engine, ENGINE);
    const told: [number, Record<Phase, number>, number][] = [];
    const lines = ["add 1", "rand", "show", "hang", "show"];
    const calls = lines.map((line) => ({ argv: line.split(" "), cwd: work }));
    let ticks = 0;
    const savedSlot = process.env["AO_VERIFY_SLOT"];
    process.env["AO_VERIFY_SLOT"] = "0";
    t.mock.method(performance, "now", () => ticks++);
    try {
      replay([...calls, { argv: ["show"], cwd: join(top, "gone") }], {
        ...options,
        orch,
        engine: [process.execPath, engine],
        timeoutMs: 3000,
        progress: (done, spent, cut) => told.push([done, { ...spent }, cut]),
      });
    } finally {
      if (savedSlot === undefined) Reflect.deleteProperty(process.env, "AO_VERIFY_SLOT");
      else process.env["AO_VERIFY_SLOT"] = savedSlot;
    }

    assert.deepEqual(
      told.map(([done, , cut]) => [done, cut]),
      [
        [1, 0],
        [2, 0],
        [3, 0],
        [4, 1],
        [5, 1],
        [6, 1],
      ],
      "the hung Python run is cut",
    );
    const spent = told.map(([, each]) => each);
    const [first, second, , , , last] = spent;
    for (const phase of ["python", "engine", "rest"] as const)
      assert.ok((first?.[phase] ?? 0) > 0, `${phase} took time on the first call`);
    assert.equal(first?.again, 0, "no second run before a call diverged");
    assert.ok((second?.again ?? 0) > 0, "the diverged call ran on Python again");
    assert.equal(last?.python, spent[4]?.python, "a call whose folder is gone runs nothing");
    const phases = ["python", "engine", "again", "rest"] as const;
    // A quick Python run after the hung one still adds to the time spent so far.
    for (const [at, each] of spent.entries())
      for (const phase of phases)
        assert.ok(each[phase] >= (spent[at - 1]?.[phase] ?? 0), `${phase} after call ${at + 1}`);
    const total = phases.reduce((sum, phase) => sum + (last?.[phase] ?? 0), 0);
    assert.equal(total, ticks - 1, "each clock tick is accounted for exactly once");
  }));
