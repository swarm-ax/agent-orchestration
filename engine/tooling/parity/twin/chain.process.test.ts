// #617 twin replay: a call that `--now` would keep from writing its ledger row writes it on both
// copies, and the rows compare, their random key in its 32-digit form still a difference. On a
// chain the engine's copy is never made Python's again: Python runs on it on every other call and
// after each call the engine hands over, so each engine reads what the other wrote, and the keys
// that copy made read as the ones Python's copy holds in their place. Each call reports the time
// spent so far by phase, and how many runs were cut.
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
// A Python side that runs only when told it was handed off. It adds a row with a fresh key, or
// `PINNED` for `pin`, shows the rows, prints the first row's key, before its time for `rand`, at 5
// decimals and at 6 on the third copy, or the id it is given for `echo`; it hangs for `hang`.
const PINNED = "16fd2706-8baf-433b-82eb-8c7fada847da";
const PYTHON = `import json, os, sys, time, uuid
if os.environ.get("_AO_HANDED_OFF") != "1":
    sys.exit("not handed off")
command, *rest = sys.argv[1:]
if rest == ["--now"]:
    sys.exit(f"orch.py {command}: error: unrecognized arguments: --now")
rows = os.path.expanduser("~/.config/agent-orchestration/rows.jsonl")
if command in ("add", "later", "skew", "pin"):
    key = "${PINNED}" if command == "pin" else str(uuid.uuid4())
    with open(rows, "a") as out:
        out.write(json.dumps({"n": int(rest[0]), "key": key}, separators=(",", ":")) + "\\n")
    print("added")
elif command == "show":
    print(open(rows).read() if os.path.exists(rows) else "", end="")
elif command in ("first", "fresh"):
    print(json.loads(open(rows).readline())["key"])
elif command == "rand":
    digits = 6 if os.environ["TMPDIR"].endswith("again.tmp") else 5
    print(json.loads(open(rows).readline())["key"], "%.*f" % (digits, time.time()), sep="\\n")
elif command == "echo":
    print(rest[0])
elif command == "hang":
    time.sleep(30)
`;
// Its engine adds the same rows with its own keys, but one field more for `skew`, hands `later`
// and `hang` over, shows its own copy's rows, and prints its first row's key, or a fresh one for
// `fresh`, with its time at 6 decimals for `rand`, or its last row's key for `echo`.
const ENGINE = `import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
const [command, n] = JSON.parse(process.argv[2]);
const rows = process.env.HOME + "/.config/agent-orchestration/rows.jsonl";
const key = randomUUID();
const answer = (stdout) => ({ deferred: false, exit: 0, stdout, stderr: "" });
let out = { deferred: true, exit: null, stdout: "", stderr: "" };
if (command === "add" || command === "skew" || command === "pin") {
  const row = command === "skew" ? { n: Number(n), key, skewed: true } : { n: Number(n), key };
  appendFileSync(rows, JSON.stringify(row) + "\\n");
  out = answer("added\\n");
} else if (command === "show") out = answer(existsSync(rows) ? readFileSync(rows, "utf8") : "");
else if (command === "first") out = answer(JSON.parse(readFileSync(rows, "utf8").split("\\n")[0]).key + "\\n");
else if (command === "fresh") out = answer(key + "\\n");
else if (command === "echo") out = answer(JSON.parse(readFileSync(rows, "utf8").trim().split("\\n").at(-1)).key + "\\n");
else if (command === "rand") {
  const first = JSON.parse(readFileSync(rows, "utf8").split("\\n")[0]).key;
  out = answer(first + "\\n" + (Date.now() / 1000).toFixed(6) + "\\n");
}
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
    // The engine hands the first row over, so Python writes it on both copies, and answers the
    // second, which repeats the first but for its random key: a 32-digit value is no id.
    const call = { argv: [...argv, "--outcome", "ok"], cwd: work };
    const rows = replay([call, call], options);
    assert.deepEqual(
      rows.map((row) => [row.command, row.verdict, row.pinned, row.wrote > 0]),
      [
        ["log", "deferred without writing", true, true],
        ["log", "diverged", true, true],
      ],
    );
  }));

void test("on a chain each engine reads what the other wrote, its keys standing for Python's", () =>
  inFakeHome((options, top, work) => {
    const [orch, engine] = [join(top, "chain.py"), join(top, "chain.mjs")];
    writeFileSync(orch, PYTHON);
    writeFileSync(engine, ENGINE);
    const words = ["add 1", "show", "later 2", "show", "first", "show", "fresh", "add 3"];
    const ends = ["pin 4", "first", `echo ${PINNED}`, "show", "skew 5", "show", "rand"];
    const calls = [...words, ...ends].map((line) => ({
      argv: line.split(" "),
      cwd: work,
    }));
    const given = { ...options, orch, engine: [process.execPath, engine] };
    const verdicts = (chain: boolean) =>
      replay(calls, { ...given, chain }).map((row) => `${row.command} ${row.verdict}`);
    // Python adds row 2 on the engine's copy after the engine hands `later` over, and reads the
    // engine's rows on its turns; the engine reads Python's row and prints its own first key for
    // Python's, but a fresh key is no key of Python's. The skewed row stays in the engine's copy,
    // so Python's next turn reads it; without a chain the copy is made Python's again. Where only
    // a time differs, shown as Python's second run shows it, the engine's first key still reads as
    // Python's on that run. Given the id Python pinned, the engine must print it, not its own key
    // that stands for it; without a chain its copy holds that id.
    assert.deepEqual(verdicts(true), [
      "add answered equal",
      "show equal on Python's turn",
      "later deferred without writing",
      "show equal on Python's turn",
      "first answered equal",
      "show equal on Python's turn",
      "fresh diverged",
      "add equal on Python's turn",
      "pin answered equal",
      "first equal on Python's turn",
      "echo diverged",
      "show equal on Python's turn",
      "skew diverged",
      "show diverged",
      "rand not reproducible",
    ]);
    assert.deepEqual(verdicts(false), [
      "add answered equal",
      "show answered equal",
      "later deferred without writing",
      "show answered equal",
      "first answered equal",
      "show answered equal",
      "fresh diverged",
      "add answered equal",
      "pin answered equal",
      "first answered equal",
      "echo answered equal",
      "show answered equal",
      "skew diverged",
      "show answered equal",
      "rand not reproducible",
    ]);
  }));

void test("each call reports how many are done, the time spent so far by phase, and runs cut", () =>
  inFakeHome((options, top, work) => {
    const [orch, engine] = [join(top, "chain.py"), join(top, "chain.mjs")];
    writeFileSync(orch, PYTHON);
    writeFileSync(engine, ENGINE);
    const told: [number, Record<Phase, number>, number][] = [];
    const lines = ["add 1", "skew 2", "show", "hang", "show"];
    const calls = lines.map((line) => ({ argv: line.split(" "), cwd: work }));
    const began = performance.now();
    replay([...calls, { argv: ["show"], cwd: join(top, "gone") }], {
      ...options,
      orch,
      engine: [process.execPath, engine],
      timeoutMs: 3000,
      progress: (done, spent, cut) => told.push([done, { ...spent }, cut]),
    });
    const took = performance.now() - began;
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
    assert.ok(total <= took, "the phases share no more time than the replay took");
  }));
