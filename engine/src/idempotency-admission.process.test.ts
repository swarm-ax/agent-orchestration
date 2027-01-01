import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { PROCESS_HANG_TIMEOUT_MS } from "../tooling/process-timeout.fixture.ts";
import { fileFlock } from "./idempotency-store.ts";
import { markWrite } from "./slice-router/wrote.ts";

// Every receipt store below is built twice: `orch_idempotency.py` runs one keyed call on the first
// and the engine's store runs it on the second. What Python refuses is never answered as a success,
// and a call left to Python finds the store as it was. Each call is repeated at once: a due sweep that
// stopped has written its mark, so the repeat may get further.
const home = fs.mkdtempSync(join(tmpdir(), "admission-"));
const closed: string[] = [];
after(() => {
  for (const path of closed) if (fs.existsSync(path)) fs.chmodSync(path, 0o700);
  fs.rmSync(home, { recursive: true, force: true });
});
const digest = (key: string) => createHash("sha256").update(key).digest("hex");
const own = digest("k");
// "1716" shares the lock of "k".
const sibling = digest("1716");
const other = "ab".repeat(32);
const ownLock = "lock-" + own.slice(0, 3);
const otherLock = "lock-" + other.slice(0, 3);
assert.equal(sibling.slice(0, 3), own.slice(0, 3));
const receipt = (stdout: string, more = {}) =>
  JSON.stringify({ fingerprint: "f", result: { status: 0, stdout, stderr: "" }, ...more });
const huge = receipt("").replace('"status":0', `"status":${"9".repeat(30)}`);
// Whether Python reads these depends on its version and settings.
const digits = receipt("", { n: 0 }).replace('"n":0', `"n":${"9".repeat(700)}`);
const nested = receipt("", { n: 0 }).replace('"n":0', `"n":${"[".repeat(300)}${"]".repeat(300)}`);
const day = 86400;
const now = Date.now() / 1000;

/** One store under construction. */
class Store {
  readonly root: string;
  readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
    this.root = join(dir, ".idempotency");
  }
  at(name: string) {
    return join(this.root, name);
  }
  put(name: string, text: string | Uint8Array = "", time = now, mode = 0o600) {
    fs.writeFileSync(this.at(name), text);
    fs.utimesSync(this.at(name), time, time);
    if (mode !== 0o600) this.shut(this.at(name), mode);
  }
  old(name: string, text: string | Uint8Array = receipt(""), mode = 0o600) {
    this.put(name, text, 1, mode);
  }
  shut(path: string, mode: number) {
    fs.chmodSync(path, mode);
    closed.push(path);
  }
  link(name: string, target = name) {
    fs.rmSync(this.at(name), { force: true });
    fs.symlinkSync(target, this.at(name));
  }
  dirAt(name: string, time = now) {
    fs.rmSync(this.at(name), { force: true });
    fs.mkdirSync(this.at(name));
    fs.utimesSync(this.at(name), time, time);
  }
  /** An old socket or pipe. */
  special(name: string, kind: "socket" | "pipe") {
    fs.rmSync(this.at(name), { force: true });
    const make = kind === "pipe" ? "os.mkfifo(n)" : "socket.socket(socket.AF_UNIX).bind(n)";
    const code = `import os, socket, sys; n = sys.argv[1]; ${make}`;
    const done = spawnSync("python3", ["-Ic", code, name], { cwd: this.root });
    assert.equal(done.status, 0);
    fs.utimesSync(this.at(name), 1, 1);
  }
  /** This process keeps the lock until it ends. */
  hold(name: string) {
    const fd = fs.openSync(this.at(name), "a", 0o600);
    const { status } = spawnSync("/usr/bin/flock", ["-xn", "3"], {
      stdio: ["ignore", "ignore", "ignore", fd],
    });
    assert.equal(status, 0);
  }
  recent() {
    this.put(".sweep", "", now - 60);
  }
  gone() {
    fs.rmSync(this.root, { recursive: true });
  }
  tree(): string[] {
    if (!fs.existsSync(this.dir)) return [];
    const shut = [this.dir, this.root].filter((path) => closed.includes(path));
    const modes = shut.map((path) => fs.statSync(path).mode & 0o777);
    for (const path of shut) fs.chmodSync(path, 0o700);
    const names = fs.readdirSync(this.dir, { recursive: true, encoding: "utf8" }).sort();
    for (const [i, path] of shut.entries()) fs.chmodSync(path, modes[i] ?? 0);
    return names;
  }
}

/**
 * What the engine does with a call Python settles: `same` leaves the same files, `refuse` refuses
 * like Python, which wrote nothing, and `python` leaves the call to it.
 */
type Way = "same" | "refuse" | "python";
type State = { build: (s: Store) => void; fresh?: Way; stored?: Way };
const both = (way: Way, change: State["build"]): State => ({
  build: change,
  fresh: way,
  stored: way,
});
const states: Record<string, State> = {
  "no store": { build: (s) => s.gone(), fresh: "same" },
  "no store in a read-only directory": {
    build: (s) => {
      s.gone();
      s.shut(s.dir, 0o500);
    },
    fresh: "refuse",
  },
  "a directory nobody may search": both("python", (s) => s.shut(s.dir, 0o600)),
  "an empty store": both("same", () => undefined),
  "a read-only store, sweep due": both("refuse", (s) => s.shut(s.root, 0o500)),
  "a read-only store, just swept": {
    build: (s) => {
      s.recent();
      s.put(ownLock);
      s.shut(s.root, 0o500);
    },
    fresh: "refuse",
    stored: "same",
  },
  "a read-only store without a lock, just swept": both("refuse", (s) => {
    s.recent();
    s.shut(s.root, 0o500);
  }),
  "a read-only store with its sweep lock, sweep due": both("refuse", (s) => {
    s.put(".sweep.lock");
    s.shut(s.root, 0o500);
  }),
  "a store in a read-only directory": both("same", (s) => s.shut(s.dir, 0o500)),
  "no parent directory": {
    build: (s) => fs.rmSync(s.dir, { recursive: true }),
    fresh: "python",
  },
  "a file in place of the store": both("refuse", (s) => {
    s.gone();
    fs.writeFileSync(s.root, "x");
  }),
  "a closed store": both("refuse", (s) => s.shut(s.root, 0)),
  "a store nobody may list, sweep due": both("same", (s) => s.shut(s.root, 0o300)),
  "a store nobody may list, just swept": both("same", (s) => {
    s.recent();
    s.shut(s.root, 0o300);
  }),
  "a store behind a link": both("python", (s) => {
    fs.renameSync(s.root, join(s.dir, "real"));
    fs.symlinkSync("real", s.root);
  }),
  "a store that links to itself": both("python", (s) => {
    s.gone();
    fs.symlinkSync(".idempotency", s.root);
  }),
  "another file and the rest of a killed write": both("same", (s) => {
    s.old("notes.txt");
    s.old(".orch-abc");
  }),

  "this key's result expired, just swept": {
    build: (s) => {
      s.recent();
      s.old(own + ".json");
    },
    stored: "same",
  },
  "this key's result expired, sweep due": {
    build: (s) => s.old(own + ".json"),
    stored: "same",
  },
  "this key's result expired and closed, sweep due": {
    build: (s) => s.old(own + ".json", "", 0),
    stored: "same",
  },
  "this key's result expired in a read-only store": {
    build: (s) => {
      s.recent();
      s.put(ownLock);
      s.old(own + ".json");
      s.shut(s.root, 0o500);
    },
    stored: "python",
  },
  "this key's receipt an old directory, sweep due": {
    build: (s) => s.dirAt(own + ".json", 1),
    stored: "same",
  },
  "this key's result closed, just swept": {
    build: (s) => {
      s.recent();
      s.put(ownLock);
      s.put(own + ".json", "", now, 0);
    },
    stored: "refuse",
  },
  "this key's receipt an old socket, sweep due": {
    build: (s) => s.special(own + ".json", "socket"),
    stored: "same",
  },
  "this key's receipt a socket, just swept": {
    build: (s) => {
      s.recent();
      s.special(own + ".json", "socket");
    },
    stored: "same",
  },
  "this key's result behind a link": {
    build: (s) => {
      s.put("target", receipt("stored"));
      s.link(own + ".json", "target");
    },
    stored: "python",
  },
  "this key's result behind a link and its lock a directory, just swept": {
    build: (s) => {
      s.recent();
      s.dirAt(ownLock);
      s.put("target", receipt("stored"));
      s.link(own + ".json", "target");
    },
    stored: "python",
  },
  "this key's receipt a directory": {
    build: (s) => {
      s.recent();
      s.put(ownLock);
      s.dirAt(own + ".json");
    },
    stored: "refuse",
  },
  // Python refuses these without a write, however old the receipt is.
  ...Object.fromEntries(
    Object.entries({
      "another command interrupted long ago": '{"fingerprint": "g"}',
      "this key interrupted long ago": '{"fingerprint": "f"}',
      "an old receipt that is not JSON": "{",
    }).map(([name, text]): [string, State] => [
      `${name} in a read-only store, just swept`,
      {
        build: (s) => {
          s.recent();
          s.put(ownLock);
          s.old(own + ".json", text);
          s.shut(s.root, 0o500);
        },
        stored: "same",
      },
    ]),
  ),
  "this key interrupted long ago, sweep due": {
    build: (s) => s.old(own + ".json", '{"fingerprint": "f"}'),
    stored: "same",
  },

  "another result expired": both("same", (s) => s.old(other + ".json")),
  "another result expired under this key's lock": both("same", (s) => s.old(sibling + ".json")),
  "another result expired and this key used with other arguments": {
    build: (s) => {
      s.put(own + ".json", receipt("stored").replace('"f"', '"g"'));
      s.old(other + ".json");
    },
    stored: "same",
  },
  "another result live": both("same", (s) => s.put(other + ".json", receipt(""))),
  "another result live and closed": both("same", (s) => s.put(other + ".json", "", now, 0)),
  "another result expired and closed": both("same", (s) => s.old(other + ".json", "", 0)),
  "another result expired and closed under this key's lock": both("same", (s) =>
    s.old(sibling + ".json", "", 0),
  ),
  "another result expired and closed, just swept": both("same", (s) => {
    s.recent();
    s.old(other + ".json", "", 0);
  }),
  "another receipt not JSON": both("same", (s) => s.old(other + ".json", "{")),
  "this key's result and an expired one closed, sweep due": {
    build: (s) => {
      s.put(ownLock);
      s.shut(s.at(own + ".json"), 0);
      s.old(other + ".json", receipt(""), 0);
    },
    stored: "same",
  },
  "an unreadable expired result whose lock is held": both("same", (s) => {
    s.old(other + ".json", receipt(""), 0);
    s.hold(otherLock);
  }),
  "an unreadable expired result whose lock is free": both("same", (s) => {
    s.old(other + ".json", receipt(""), 0);
    s.put(otherLock);
  }),
  "another key interrupted long ago": both("same", (s) =>
    s.old(other + ".json", '{"fingerprint": "f"}'),
  ),
  "another receipt a directory": both("same", (s) => s.dirAt(other + ".json", 1)),
  "another receipt a socket": both("same", (s) => s.special(other + ".json", "socket")),
  "another receipt empty": both("same", (s) => s.old(other + ".json", "")),
  "another receipt not UTF-8": both("same", (s) => s.old(other + ".json", Uint8Array.of(255))),
  "another receipt with a result of another shape": both("same", (s) =>
    s.old(other + ".json", receipt("").replace('"status":0', '"status":true')),
  ),
  "another receipt that is a list": both("same", (s) => s.old(other + ".json", "[]")),
  "another receipt with a relative ledger": both("same", (s) =>
    s.old(other + ".json", receipt("", { ledger: "ledger.jsonl" })),
  ),
  "another receipt without a fingerprint": both("same", (s) =>
    s.old(other + ".json", receipt("").replace('"fingerprint"', '"print"')),
  ),
  "another receipt whose result is a list": both("same", (s) =>
    s.old(other + ".json", '{"fingerprint": "f", "result": []}'),
  ),
  "another receipt whose result has no output": both("same", (s) =>
    s.old(other + ".json", receipt("").replace('"stdout"', '"text"')),
  ),
  "another result with a huge status": both("same", (s) => s.old(other + ".json", huge)),
  "another receipt with a number of 700 digits": both("python", (s) =>
    s.old(other + ".json", digits),
  ),
  "another receipt nested 300 deep": both("python", (s) => s.old(other + ".json", nested)),
  "another receipt nested 300 deep whose lock is held": both("same", (s) => {
    s.old(other + ".json", nested);
    s.hold(otherLock);
  }),
  "another receipt linking to itself": both("same", (s) => s.link(other + ".json")),
  "another receipt linking to itself whose lock is held": both("same", (s) => {
    s.link(other + ".json");
    s.hold(otherLock);
  }),
  "another receipt linking below a file": both("same", (s) => {
    s.old("target");
    s.link(other + ".json", "target/x");
  }),
  "another receipt linking to a live one": both("same", (s) => {
    s.put("target", receipt(""));
    s.link(other + ".json", "target");
  }),
  "another receipt linking to an expired one": both("same", (s) => {
    s.old("target");
    s.link(other + ".json", "target");
  }),
  "another receipt linking to an expired one closed": both("same", (s) => {
    s.old("target", "", 0);
    s.link(other + ".json", "target");
  }),
  "another receipt linking to an old directory": both("same", (s) => {
    s.dirAt("target", 1);
    s.link(other + ".json", "target");
  }),
  "another receipt linking to an old socket": both("same", (s) => {
    s.special("target", "socket");
    s.link(other + ".json", "target");
  }),
  "another receipt linking to an expired one whose lock is held": both("same", (s) => {
    s.old("target");
    s.link(other + ".json", "target");
    s.hold(otherLock);
  }),
  "another receipt linking to nothing": both("same", (s) => s.link(other + ".json", "target")),

  // What was cleaned before the refusal stays cleaned.
  ...Object.fromEntries(
    Object.entries<(s: Store, name: string) => void>({
      closed: (s, name) => s.old(name, "", 0),
      "a directory": (s, name) => s.dirAt(name, 1),
      "a socket": (s, name) => s.special(name, "socket"),
      "a link to a closed one": (s, name) => {
        s.old("target", "", 0);
        s.link(name, "target");
      },
      "a link to itself": (s, name) => s.link(name),
    }).map(([name, stop]) => [
      `one of seven expired results ${name}`,
      both("same", (s) => {
        for (const digit of "123567") s.old(digit.repeat(64) + ".json");
        stop(s, "4".repeat(64) + ".json");
      }),
    ]),
  ),
  "another result expired and this key's lock a directory": both("same", (s) => {
    s.old(other + ".json");
    s.dirAt(ownLock);
  }),

  "this key's lock behind a link": both("python", (s) => {
    s.recent();
    s.link(ownLock, "elsewhere");
  }),
  "this key's lock behind a link, sweep due": both("python", (s) => s.link(ownLock, "elsewhere")),
  "this key's lock a directory, just swept": both("refuse", (s) => {
    s.recent();
    s.dirAt(ownLock);
  }),
  "this key's lock a directory, sweep due": both("same", (s) => s.dirAt(ownLock)),
  "this key's lock read-only, just swept": both("refuse", (s) => {
    s.recent();
    s.put(ownLock, "", now, 0o400);
  }),
  "this key's lock write-only, just swept": both("refuse", (s) => {
    s.recent();
    s.put(ownLock, "", now, 0o200);
  }),
  "this key's lock read-only, sweep due": both("same", (s) => s.put(ownLock, "", now, 0o400)),
  "an expired result whose lock is a link": both("python", (s) => {
    s.old(other + ".json");
    s.link(otherLock, "elsewhere");
  }),
  "an expired result whose lock is a directory": both("same", (s) => {
    s.old(other + ".json");
    s.dirAt(otherLock);
  }),
  "an expired result whose lock is read-only": both("same", (s) => {
    s.old(other + ".json");
    s.put(otherLock, "", now, 0o400);
  }),

  "a sweep mark from the future": both("same", (s) => {
    s.put(".sweep", "", now + day);
    s.old(other + ".json");
  }),
  "a sweep mark linking to itself": both("refuse", (s) => s.link(".sweep")),
  "a sweep mark linking below a file": both("refuse", (s) => {
    s.old("target");
    s.link(".sweep", "target/x");
  }),
  "a sweep mark linking to nothing": both("same", (s) => s.link(".sweep", "target")),
  "an old directory as the sweep mark": both("same", (s) => s.dirAt(".sweep", 1)),
  "an old closed sweep mark": both("same", (s) => s.old(".sweep", "", 0)),
  "a read-only sweep lock, sweep due": both("refuse", (s) => s.put(".sweep.lock", "", now, 0o400)),
  "a read-only sweep lock, just swept": both("same", (s) => {
    s.recent();
    s.put(".sweep.lock", "", now, 0o400);
  }),
  "a directory as the sweep lock": both("refuse", (s) => s.dirAt(".sweep.lock")),
  "a sweep lock behind a link": both("python", (s) => s.link(".sweep.lock", "elsewhere")),
};

type Seen = { answer: string; runs: number };
/** One keyed call per listed directory by the frozen Python, in one process. */
function python(dirs: readonly string[]): Seen[] {
  const scripts = fileURLToPath(
    new URL("../../skills/agent-orchestration/scripts", import.meta.url),
  );
  const code = `import argparse, json, sys
sys.path.insert(0, sys.argv[1])
import orch_core as core
import orch_idempotency as store
store._durable = False
store._fingerprint = lambda args: "f"
seen = []
for home in json.load(sys.stdin):
    args = argparse.Namespace(cmd="log", idempotency_key="k", assets=home + "/assets.yaml", ledger=None)
    runs = []
    def invoke(_):
        runs.append(1)
        return {"status": 0, "stdout": "ran", "stderr": ""}
    try:
        answer = store.execute(core, args, invoke)["stdout"]
    except ValueError as exc:
        answer = str(exc)
    except OSError:
        answer = "${CLOSED}"
    seen.append({"answer": answer, "runs": len(runs)})
print(json.dumps(seen))`;
  const done = spawnSync("python3", ["-IB", "-c", code, scripts], {
    input: JSON.stringify(dirs),
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.equal(done.status, 0, done.stderr);
  return JSON.parse(done.stdout) as Seen[];
}
const CLOSED =
  "restore access to the idempotency receipts directory and check the mutation state before retrying";

function build(name: string, state: State, stored: boolean): Store {
  const store = new Store(join(home, name));
  fs.mkdirSync(store.root, { recursive: true, mode: 0o700 });
  if (stored) store.put(own + ".json", receipt("stored"));
  state.build(store);
  return store;
}
/** One keyed call by the engine's store, or `undefined` when it leaves the call to Python. */
function engine(store: Store, options: Parameters<typeof fileFlock>[5] = {}): Seen | undefined {
  let runs = 0;
  const outcome = fileFlock(
    store.root,
    "k",
    7,
    { fingerprint: "f", ledger: join(store.dir, "ledger.jsonl") },
    () => {
      runs += 1;
      return { result: { status: 0, stdout: "ran", stderr: "" }, streams: [], files: [] };
    },
    options,
  );
  if (!outcome) {
    assert.equal(runs, 0);
    return undefined;
  }
  return { answer: "result" in outcome ? outcome.result.stdout : outcome.message, runs };
}
const STOPPED =
  "check that the files this command writes are free and writable, and retry the same command: nothing ran";
const cells = Object.entries(states).flatMap(([name, state]) =>
  [false, true].flatMap((stored) => {
    const way = stored ? state.stored : state.fresh;
    return way === undefined ? [] : [{ name, state, stored, way }];
  }),
);
/** Python's answers and files after one call on `single`, and after two on `twice`. */
const copies = (kind: string) =>
  cells.map(({ state, stored }, i) => build(`${kind}-${i}`, state, stored));
const single = copies("once");
const twice = copies("twice");
const found = single.map((store) => store.tree());
const answers = python([...single, ...twice, ...twice].map(({ dir }) => dir));

for (const [i, { name, state, stored, way }] of cells.entries())
  void test(`${stored ? "a replay" : "a first run"} with ${name}: ${way}`, () => {
    const store = build(`node-${i}`, state, stored);
    const answer = engine(store);
    if (way === "python") {
      assert.deepEqual([answer, store.tree()], [undefined, found[i]]);
      return;
    }
    assert.deepEqual([answer, store.tree()], [answers[i], single[i]?.tree()]);
    if (way === "refuse") assert.deepEqual([answer?.answer, store.tree()], [CLOSED, found[i]]);
    const again = [engine(store), store.tree()];
    assert.deepEqual(again, [answers[i + 2 * cells.length], twice[i]?.tree()]);
  });

for (const [i, { name, state, stored, way }] of cells.entries())
  if (stored && answers[i]?.answer === CLOSED)
    void test(`a stored result is not checked with ${name}`, () => {
      const store = build(`checked-${i}`, state, stored);
      const answer = engine(store, { revalidate: () => assert.fail("checked") });
      const left = way === "python";
      assert.deepEqual(
        [answer, store.tree()],
        [left ? undefined : answers[i], left ? found[i] : single[i]?.tree()],
      );
    });

for (const [i, { name, state, stored, way }] of cells.entries())
  if (way === "refuse")
    void test(`${stored ? "a replay" : "a first run"} with ${name} is refused before the handler is asked`, () => {
      const store = build(`asked-${i}`, state, stored);
      const answer = engine(store, { admit: () => assert.fail("asked") });
      assert.deepEqual([answer, store.tree()], [answers[i], found[i]]);
    });

for (const [far, near] of [
  [other, sibling],
  [sibling, other],
] as const)
  void test(`the first receipt in the directory decides who answers: ${far.slice(0, 3)}`, () => {
    const store = build(`order-${far}`, { build: () => undefined }, false);
    store.old(far + ".json", digits);
    store.special(near + ".json", "socket");
    const before = store.tree();
    const dir = fs.opendirSync(store.root);
    const first = dir.readSync()?.name;
    dir.closeSync();
    const answer = engine(store);
    if (first === far + ".json") assert.deepEqual([answer, store.tree()], [undefined, before]);
    else assert.deepEqual(answer, { answer: CLOSED, runs: 0 });
  });

/** What another process does to a store the engine has already read, and before it takes a lock. */
const races: Record<string, { before?: State["build"]; change: State["build"] }> = {
  "nothing changes": { change: () => undefined },
  "its sweep runs": {
    before: (s) => s.old(other + ".json"),
    change: (s) => {
      s.recent();
      fs.rmSync(s.at(other + ".json"));
    },
  },
  "an expired result becomes unreadable": {
    before: (s) => s.old(other + ".json"),
    change: (s) => s.shut(s.at(other + ".json"), 0),
  },
  "an expired result becomes a socket": {
    before: (s) => s.old(other + ".json"),
    change: (s) => s.special(other + ".json", "socket"),
  },
  "an expired result gets a huge status": {
    before: (s) => s.old(other + ".json"),
    change: (s) => s.old(other + ".json", huge),
  },
  "an expired result becomes a link to another": {
    before: (s) => s.old("target"),
    change: (s) => s.link(other + ".json", "target"),
  },
  "an expired result becomes a link to a closed one": {
    before: (s) => s.old("target", "", 0),
    change: (s) => s.link(other + ".json", "target"),
  },
  "an expired result becomes a link to a directory": {
    before: (s) => s.dirAt("target", 1),
    change: (s) => s.link(other + ".json", "target"),
  },
  "an expired result's lock becomes a directory": {
    before: (s) => s.old(other + ".json"),
    change: (s) => s.dirAt(otherLock),
  },
  "the sweep mark becomes a directory": { change: (s) => s.dirAt(".sweep", 1) },
  "the sweep lock becomes a directory": { change: (s) => s.dirAt(".sweep.lock") },
  "the store becomes read-only": { change: (s) => s.shut(s.root, 0o500) },
  "the store is deleted": { change: (s) => s.gone() },
  "this key's lock becomes a directory": { change: (s) => s.dirAt(ownLock) },
  "this key's result appears": { change: (s) => s.put(own + ".json", receipt("stored")) },
  "another command takes this key": {
    change: (s) => s.put(own + ".json", receipt("stored").replace('"f"', '"g"')),
  },
  "this key is reserved and not finished": {
    change: (s) => s.put(own + ".json", '{"fingerprint": "f"}'),
  },
  "an unreadable receipt for this key appears": {
    change: (s) => s.put(own + ".json", "", now, 0),
  },
};
const raced = Object.entries(races).map(([name, { before, change }], i) => {
  const store = (kind: string) => build(`${kind}-${i}`, { build: (s) => before?.(s) }, false);
  const theirs = store("raced");
  change(theirs);
  return { name, change, theirs, ours: store("race") };
});
const settled = python(raced.map(({ theirs }) => theirs.dir));
for (const [i, { name, change, theirs, ours }] of raced.entries())
  void test(`a first run answers like Python when, once its store was read, ${name}`, () => {
    const answer = engine(ours, {
      admit: () => {
        change(ours);
        return true;
      },
    });
    assert.deepEqual([answer, ours.tree()], [settled[i], theirs.tree()]);
  });

for (const [name, change] of Object.entries({
  "the store becomes a file": (s: Store) => {
    s.gone();
    fs.writeFileSync(s.root, "x");
  },
  "this key's lock becomes a link": (s: Store) => s.link(ownLock, "elsewhere"),
  "this key's lock becomes a pipe": (s: Store) => {
    s.recent();
    s.special(ownLock, "pipe");
  },
  // Python waits for ever to open a pipe.
  "an old receipt becomes a pipe": (s: Store) => s.special(other + ".json", "pipe"),
  "an old receipt nests 300 deep": (s: Store) => s.old(other + ".json", nested),
}))
  void test(`nothing runs and nothing is left to Python when, once its store was read, ${name}`, () => {
    const store = build(name, { build: () => undefined }, false);
    const answer = engine(store, {
      admit: () => {
        change(store);
        return true;
      },
    });
    assert.deepEqual(answer, { answer: CLOSED, runs: 0 });
  });

const expired = (s: Store) => s.old(own + ".json");
for (const [name, state, stored, options] of [
  ["a first run the handler leaves", () => undefined, false, { admit: () => false }],
  ["an expired key whose rerun the handler leaves", expired, true, { admit: () => false }],
  [
    "a stored result that cannot be checked",
    (s: Store) => s.put(ownLock),
    true,
    { revalidate: () => undefined },
  ],
  [
    "a stored result without its lock file that cannot be checked",
    () => undefined,
    true,
    { revalidate: () => undefined },
  ],
] as const)
  void test(`${name} is Python's before the due sweep changes the store`, () => {
    const store = build(name, { build: state }, stored);
    const before = store.tree();
    assert.deepEqual([engine(store, options), store.tree()], [undefined, before]);
  });

void test("a stored result without its lock file is checked once and gets the file like Python", () => {
  const i = cells.findIndex(({ name, stored }) => stored && name === "an empty store");
  const store = build("no lock file", { build: () => undefined }, true);
  let checks = 0;
  const revalidate = (previous: { status: number; stdout: string; stderr: string }) => {
    checks += 1;
    return previous;
  };
  const answer = engine(store, { revalidate });
  assert.deepEqual([answer, store.tree(), checks], [answers[i], single[i]?.tree(), 1]);
});

for (const kind of [own, other])
  void test(`an old pipe as the receipt of ${kind === own ? "this" : "another"} key is refused at once`, () => {
    const store = build(`pipe-${kind}`, { build: (s) => s.special(kind + ".json", "pipe") }, false);
    assert.deepEqual(engine(store), { answer: CLOSED, runs: 0 });
  });

void test("an old receipt that links to a device is Python's before the store changes", (t) => {
  const store = build("device", { build: (s) => s.link(other + ".json", "/dev/null") }, false);
  const before = store.tree();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 1e12 });
  assert.deepEqual([engine(store), store.tree()], [undefined, before]);
});

void test("a receipt that changes between two tries of the handler asks for a retry", () => {
  const store = build("between", { build: (s) => s.recent() }, false);
  let runs = 0;
  const ledger = join(store.dir, "ledger.jsonl");
  const outcome = fileFlock(store.root, "k", 7, { fingerprint: "f", ledger }, () => {
    runs += 1;
    store.link(own + ".json", "target");
    return undefined;
  });
  assert.ok(
    outcome && "message" in outcome && outcome.message.startsWith("retry the same command"),
  );
  assert.equal(runs, 1);
});

void test("a result that appears and cannot be checked asks for a retry and runs nothing", () => {
  const store = build("appears", { build: () => undefined }, false);
  const admit = () => {
    store.put(own + ".json", receipt("stored"));
    return true;
  };
  const answer = engine(store, { admit, revalidate: () => undefined });
  assert.equal(answer?.runs, 0);
  assert.ok(answer.answer.startsWith("retry the same command"));
  assert.equal(engine(store, { revalidate: () => undefined }), undefined);
});

void test("a reservation that fails names the store even when the handler hides the fault", () => {
  const store = build("unwritable", { build: (s) => s.recent() }, false);
  store.put(ownLock);
  const ledger = join(store.dir, "ledger.jsonl");
  const outcome = fileFlock(
    store.root,
    "k",
    7,
    { fingerprint: "f", ledger },
    () => {
      assert.throws(() => markWrite(ledger));
      return undefined;
    },
    {
      admit: () => {
        store.shut(store.root, 0o500);
        return true;
      },
    },
  );
  assert.deepEqual(outcome, { code: -32000, message: CLOSED });
});

for (const [name, stops, seen] of [
  ["that stops before its first write runs again", 1, { answer: "ran", runs: 2 }],
  ["that always stops asks for free files", Infinity, { answer: STOPPED, runs: 6 }],
] as const)
  void test(`a handler ${name}`, () => {
    const store = build(name, { build: () => undefined }, false);
    let runs = 0;
    const ledger = join(store.dir, "ledger.jsonl");
    const outcome = fileFlock(store.root, "k", 7, { fingerprint: "f", ledger }, () => {
      runs += 1;
      if (runs <= stops) return undefined;
      return { result: { status: 0, stdout: "ran", stderr: "" }, streams: [], files: [] };
    });
    assert.ok(outcome);
    const answer = "result" in outcome ? outcome.result.stdout : outcome.message;
    assert.deepEqual({ answer, runs }, seen);
  });

void test("a handler that stops after a long wait does not run again", (t) => {
  const store = build("patience", { build: () => undefined }, false);
  let clock = 0;
  t.mock.method(performance, "now", () => (clock += 6000));
  let runs = 0;
  const ledger = join(store.dir, "ledger.jsonl");
  const outcome = fileFlock(store.root, "k", 7, { fingerprint: "f", ledger }, () => {
    runs += 1;
    return undefined;
  });
  assert.deepEqual([outcome, runs], [{ code: -32000, message: STOPPED }, 1]);
});

void test("a durable repeat names the output that is missing, then repeats once it is back", () => {
  const store = build("durable", { build: () => undefined }, false);
  const output = join(fs.realpathSync(store.dir), "plan.md");
  const files = [{ path: output, transient: false }];
  store.put(own + ".json", receipt("stored", { streams: [], files }));
  const options = { durable: { cwd: store.dir, env: { HOME: store.dir, TMPDIR: store.dir } } };
  const restore = `restore ${output} before retrying with the same key`;
  assert.deepEqual(engine(store, options), { answer: restore, runs: 0 });
  fs.writeFileSync(output, "");
  assert.deepEqual(engine(store, options), { answer: "stored", runs: 0 });
});
