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

// Every receipt store below is built twice: `orch_idempotency.py` runs one keyed call on the first
// and the engine's store runs it on the second. What Python refuses is never answered as a success,
// and a call left to Python finds the store as it was.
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
  put(name: string, text = "", time = now, mode = 0o600) {
    fs.writeFileSync(this.at(name), text);
    fs.utimesSync(this.at(name), time, time);
    if (mode !== 0o600) this.shut(this.at(name), mode);
  }
  old(name: string, text = receipt(""), mode = 0o600) {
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
 * What the engine does with a call Python settles: `same` leaves the same files, `files` gives the
 * same answer and leaves others, `refuse` refuses like Python, which wrote nothing, and `python`
 * leaves the call to it.
 */
type Way = "same" | "files" | "refuse" | "python";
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
  "a store nobody may list, sweep due": both("python", (s) => s.shut(s.root, 0o300)),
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
    stored: "files",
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
    stored: "python",
  },
  "this key's result closed, just swept": {
    build: (s) => {
      s.recent();
      s.put(ownLock);
      s.put(own + ".json", "", now, 0);
    },
    stored: "refuse",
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
    stored: "files",
  },

  "another result expired": both("same", (s) => s.old(other + ".json")),
  "another result expired under this key's lock": both("same", (s) => s.old(sibling + ".json")),
  "another result live": both("same", (s) => s.put(other + ".json", receipt(""))),
  "another result live and closed": both("same", (s) => s.put(other + ".json", "", now, 0)),
  "another result expired and closed": both("python", (s) => s.old(other + ".json", "", 0)),
  "another result expired and closed under this key's lock": both("python", (s) =>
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
    stored: "files",
  },
  "an unreadable expired result whose lock is held": both("same", (s) => {
    s.old(other + ".json", receipt(""), 0);
    s.hold(otherLock);
  }),
  "an unreadable expired result whose lock is free": both("python", (s) => {
    s.old(other + ".json", receipt(""), 0);
    s.put(otherLock);
  }),
  "another key interrupted long ago": both("same", (s) =>
    s.old(other + ".json", '{"fingerprint": "f"}'),
  ),
  "another receipt a directory": both("python", (s) => s.dirAt(other + ".json", 1)),
  "another receipt linking to itself": both("python", (s) => s.link(other + ".json")),
  "another receipt linking to an expired one": both("python", (s) => {
    s.old("target");
    s.link(other + ".json", "target");
  }),
  "another receipt linking to nothing": both("same", (s) => s.link(other + ".json", "target")),

  "this key's lock behind a link": both("python", (s) => {
    s.recent();
    s.link(ownLock, "elsewhere");
  }),
  "this key's lock a directory, just swept": both("refuse", (s) => {
    s.recent();
    s.dirAt(ownLock);
  }),
  "this key's lock a directory, sweep due": both("python", (s) => s.dirAt(ownLock)),
  "this key's lock read-only, just swept": both("refuse", (s) => {
    s.recent();
    s.put(ownLock, "", now, 0o400);
  }),
  "this key's lock write-only, just swept": both("refuse", (s) => {
    s.recent();
    s.put(ownLock, "", now, 0o200);
  }),
  "this key's lock read-only, sweep due": both("python", (s) => s.put(ownLock, "", now, 0o400)),
  "an expired result whose lock is a link": both("python", (s) => {
    s.old(other + ".json");
    s.link(otherLock, "elsewhere");
  }),
  "an expired result whose lock is a directory": both("python", (s) => {
    s.old(other + ".json");
    s.dirAt(otherLock);
  }),
  "an expired result whose lock is read-only": both("python", (s) => {
    s.old(other + ".json");
    s.put(otherLock, "", now, 0o400);
  }),

  "a sweep mark from the future": both("same", (s) => {
    s.put(".sweep", "", now + day);
    s.old(other + ".json");
  }),
  "a sweep mark linking to itself": both("refuse", (s) => s.link(".sweep")),
  "a sweep mark linking to nothing": both("same", (s) => s.link(".sweep", "target")),
  "an old directory as the sweep mark": both("python", (s) => s.dirAt(".sweep", 1)),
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
/** One keyed call per directory by the frozen Python, in one process. */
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
const cells = Object.entries(states).flatMap(([name, state]) =>
  [false, true].flatMap((stored) => {
    const way = stored ? state.stored : state.fresh;
    return way === undefined ? [] : [{ name, state, stored, way }];
  }),
);
const theirs = cells.map(({ state, stored }, i) => build(`python-${i}`, state, stored));
const found = theirs.map((store) => store.tree());
const answers = python(theirs.map(({ dir }) => dir));

for (const [i, { name, state, stored, way }] of cells.entries())
  void test(`${stored ? "a replay" : "a first run"} with ${name}: ${way}`, () => {
    const store = build(`node-${i}`, state, stored);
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
    );
    const left = theirs[i]?.tree();
    if (way === "python") {
      assert.deepEqual(
        { outcome, runs, tree: store.tree() },
        { outcome: undefined, runs: 0, tree: found[i] },
      );
      return;
    }
    assert.ok(outcome);
    const answer = "result" in outcome ? outcome.result.stdout : outcome.message;
    assert.deepEqual({ answer, runs }, answers[i]);
    if (way === "refuse") {
      assert.equal(answer, CLOSED);
      assert.deepEqual(left, found[i]);
    }
    if (way !== "files") assert.deepEqual(store.tree(), left);
  });

void test("a store replaced by a file after it was read is refused, and nothing runs", () => {
  const store = build("race", { build: () => undefined }, false);
  const admit = () => {
    store.gone();
    fs.writeFileSync(store.root, "x");
    return true;
  };
  const ledger = join(store.dir, "ledger.jsonl");
  const run = () => assert.fail("the command ran");
  const outcome = fileFlock(store.root, "k", 7, { fingerprint: "f", ledger }, run, { admit });
  assert.deepEqual(outcome, { code: -32000, message: CLOSED });
  assert.deepEqual(store.tree(), [".idempotency"]);
});
