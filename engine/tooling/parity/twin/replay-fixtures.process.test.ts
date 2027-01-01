// #617 twin replay T2: the fake home the replay's process tests run in, and the fake Python and
// engine sides they write into it and replay. No test runs here.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";

import type { ReplayOptions } from "./replay.ts";

export const ORCH = join(
  import.meta.dirname,
  "../../../../skills/agent-orchestration/scripts/orch.py",
);
const ASSETS = "version: 1\nupdated: 2026-11-20T09:00:00+00:00\npreferences: {}\nproviders: []\n";
const PLAN = `# Fixture plan

## Current state

- Owner thread: t-1

### Items

| ID | Item | State | PR / issue | Needs owner | Note | After | Updated | Asked at | Rejected decisions |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| item-1 | Seed item | pending | | no | | | | | |
`;
const SEED = "8f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";

export interface Fixture {
  readonly top: string;
  readonly home: string;
  readonly work: string;
  readonly scratch: string;
  readonly options: ReplayOptions;
}

/** `check` over a fake home with a plan, assets and a work folder under `parent`, removed afterwards. */
export async function inFakeHome(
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

// A Python side that prints its time with or without `--now`, a given id, an id in a file, an id
// from its environment, or a fresh id, fails with exit 3, writes a fresh id into its copy, and
// dials the daemon unless told not to. It also prints a random token between two fixed lines, keeps
// one in a file, drops a file with a random name, lists the dropped files, prints its time later on
// the third copy, counts its calls in its copy, prints its time at 5 decimals and stalls on the
// third copy after printing it at 6 for `slow`, stalls on its own copy for `cutfirst`, and prints
// its time only after a pause on the third copy for `ahead`. Its engine prints the time or a fresh
// id, fails alike, defers the write, and dials alike; it prints its own token, after the wrong last
// line for `badtoken`, keeps its own, answers `drop`, `late` and `bump` otherwise without writing,
// lists one file too many, answers `cutfirst` as the third copy does, and prints a time three
// seconds ahead for `ahead`. For `summary`, Python writes its time in seconds into a worktrees
// summary, at 5 decimals and at 6 on the third copy, and the engine writes it in milliseconds. For
// `emptied`, Python keeps a token and the engine an empty file. Python prints its time in seconds:
// for `handed` at 6 decimals when told it was handed off and at 1 otherwise, and for `marked`, when
// told so, at 5 decimals and at 6 after a pause on the third copy. The engine prints its own at 1
// decimal for `handed`, and at 6, as Python's second run, for `marked`, `slow` and `peek`. For
// `stash`, Python's first and second runs each leave their own file; for `peek`, Python prints
// which of the two it finds and its time, at 5 decimals and at 6 on the third copy, and the engine
// the first alone.
export const STAMPS = `import datetime, os, secrets, socket, sys, time, uuid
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
export const STAMPS_ENGINE = `import { randomBytes, randomUUID } from "node:crypto";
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
answers.handed = [0, (Date.now() / 1000).toFixed(1) + "\\n"];
answers.marked = answers.slow = [0, (Date.now() / 1000).toFixed(6) + "\\n"];
answers.stash = [0, ""];
answers.peek = [0, "True False " + answers.marked[1]];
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

export { PROCESS_HANG_TIMEOUT_MS } from "../../process-timeout.fixture.ts";
