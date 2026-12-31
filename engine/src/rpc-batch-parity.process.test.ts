import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test, type TestContext } from "node:test";

import { pythonRegex } from "./parity/regex.ts";

const cli = new URL("./cli.ts", import.meta.url).pathname;
const bridge = new URL("../bridge.py", import.meta.url).pathname;
const KEY = "key";
const NAME = createHash("sha256").update(KEY).digest("hex");
const DEFER = '{"status":"defer"}\n';
const REFUSED = -32000;
const flock = fs.existsSync("/usr/bin/flock");

type Reply = { id: unknown; result?: { status: number }; error?: { code: number } };
type Run = { status: number | null; stdout: string; stderr: string; files: string[] };
type Box = ReturnType<typeof makeBox> & { umask?: number };
type Prepare = (box: Box) => void;

function makeBox(t: TestContext) {
  const root = fs.mkdtempSync(join(tmpdir(), "rpc-batch-"));
  const config = join(root, "home/.config/agent-orchestration");
  const store = join(config, ".idempotency");
  t.after(() => clear({ root, store }));
  return {
    root,
    config,
    cwd: join(root, "cwd"),
    store,
    ledger: join(config, "ledger.jsonl"),
    receipt: join(store, NAME + ".json"),
    lock: join(store, "lock-" + NAME.slice(0, 3)),
    env: {
      HOME: join(root, "home"),
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      LANG: "C.UTF-8",
      AGENT_ORCHESTRATION_ASSETS: join(config, "assets.yaml"),
    },
  };
}

/** A read-only folder must be opened again before it can be removed. */
function clear({ root, store }: { root: string; store: string }) {
  for (const path of [join(store, ".."), store, join(store, "../plans")]) {
    const found = fs.lstatSync(path, { throwIfNoEntry: false });
    if (found?.isDirectory() === true) fs.chmodSync(path, 0o700);
  }
  fs.rmSync(root, { recursive: true, force: true });
}

/** Both engines run at the same paths, one after the other, so every byte can be compared. */
function reset(box: Box, prepare: Prepare) {
  clear(box);
  fs.mkdirSync(box.config, { recursive: true });
  fs.mkdirSync(box.cwd);
  fs.writeFileSync(
    join(box.config, "assets.yaml"),
    "preferences:\n  runtime:\n    durability: off\n",
  );
  fs.writeFileSync(join(box.cwd, "page.json"), '{"threads":[],"next":null}');
  const host = join(box.root, "home/.local/state/agent-orchestration");
  fs.mkdirSync(host, { recursive: true });
  fs.writeFileSync(join(host, "host-id"), "0".repeat(32) + "\n", { mode: 0o600 });
  prepare(box);
}

const sweeps = new Set([".sweep", ".sweep.lock"]);
const randomId = pythonRegex("[0-9a-f]{32}", "g");

const clock = pythonRegex('"ts":"[^"]*"', "g");
const plain = (text: string) =>
  text.replaceAll(NAME, "NAME").replaceAll(randomId, "ID").replaceAll(clock, "TS");

/** Every entry with its mode and content. Random row ids, clocks and SQLite pages are left out. */
function files(root: string): string[] {
  const seen: string[] = [];
  const walk = (dir: string) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const path = join(dir, name);
      const info = fs.lstatSync(path);
      const entry = `${plain(path.slice(root.length))} ${(info.mode & 0o777).toString(8)} `;
      if (sweeps.has(name)) continue;
      if (info.isDirectory()) {
        seen.push(entry + "directory");
        walk(path);
      } else if (info.isSymbolicLink()) seen.push(entry + "to " + fs.readlinkSync(path));
      else if (name.endsWith(".sqlite")) seen.push(entry + "sqlite");
      else if ((info.mode & 0o400) === 0) seen.push(`${entry}${info.size} bytes`);
      else seen.push(entry + plain(fs.readFileSync(path, "utf8")));
    }
  };
  walk(root);
  return seen;
}

type Mode = { veto?: "context" | "process"; node?: string[]; python?: string };

function runTs(box: Box, request: unknown, { veto, node = [] }: Mode = {}): Run {
  const blocked = { ...box.env, AO_ALLOW_PYTHON: "0" };
  const env = veto === "context" ? blocked : box.env;
  const done = spawnSync(process.execPath, [...node, cli, "--rpc-worker"], {
    cwd: box.cwd,
    env: veto === "process" ? blocked : box.env,
    input: frame(box, request, env),
    encoding: "utf8",
    timeout: 30_000,
  });
  return finished(box, done);
}

function runPython(box: Box, request: unknown, { python }: Mode = {}): Run {
  const start = python === undefined ? ["-I"] : ["-I", "-c", python];
  const done = spawnSync("python3", [...start, bridge, "--serve"], {
    cwd: box.cwd,
    env: box.env,
    input: frame(box, request, box.env),
    encoding: "utf8",
    timeout: 30_000,
  });
  return finished(box, done);
}

function frame(box: Box, request: unknown, env: NodeJS.ProcessEnv): string {
  const text = typeof request === "string" ? request : JSON.stringify(request);
  return JSON.stringify({ cwd: box.cwd, env, umask: box.umask ?? 0o077 }) + "\t" + text + "\n";
}

function finished(box: Box, done: SpawnSyncReturns<string>): Run {
  assert.ifError(done.error);
  const { status, stdout, stderr } = done;
  return { status, stdout, stderr, files: files(box.root) };
}

const mutate = (id: unknown, command: string, argv: string[]) => ({
  jsonrpc: "2.0",
  ...(id === undefined ? {} : { id }),
  method: "mutate",
  params: { command, argv },
});
const query = (id: number, command: string, ...argv: string[]) => ({
  ...mutate(id, command, argv),
  method: "query",
});
const snapshot = (id: unknown = 1, out = "saved") =>
  mutate(id, "snapshot", ["--from", "t3", "page.json", "--out", out]);
const row = "--event friction --ref item-7 --note note --repo orchard".split(" ");
const log = (id: unknown) => mutate(id, "log", [...row, "--now", "2026-12-31T10:00:00Z"]);
const keyed = (id: unknown = 2) => mutate(id, "log", [...row, "--idempotency-key", KEY]);

/** The receipt Python itself writes for `keyed`, then `change`. */
const afterPython =
  (change: Prepare): Prepare =>
  (box) => {
    assert.ok(runPython(box, keyed()).stdout.includes('"status":0'));
    change(box);
  };
const expire: Prepare = ({ receipt }) => fs.utimesSync(receipt, 1, 1);
const ledgerDirectory: Prepare = ({ ledger }) => {
  fs.rmSync(ledger, { force: true });
  fs.mkdirSync(ledger);
};
const COMMAND_DEFERS = "expired receipt, and the command now defers";
const brokenLedgerLock: Prepare = ({ ledger }) =>
  fs.writeFileSync(ledger + ".write.lock.sqlite", "bad".repeat(300), { mode: 0o600 });
const inStore =
  (change: Prepare): Prepare =>
  (box) => {
    fs.mkdirSync(box.store, { mode: 0o700 });
    change(box);
  };

const codes = (run: Run): unknown[] =>
  (JSON.parse(run.stdout) as Reply[]).map(({ id, error }) => [id, error?.code]);

function assertBlocked(box: Box, prepare: Prepare, batch: unknown[], ids: unknown[]) {
  const same = (run: Run, before: string[], label: string) => {
    assert.equal(run.status, 0, label);
    assert.equal(run.stderr, "", label);
    assert.deepEqual(run.files, before, label);
  };
  reset(box, prepare);
  const before = files(box.root);
  const open = runTs(box, batch);
  same(open, before, "Python allowed");
  assert.equal(open.stdout, DEFER);
  const refused = runTs(box, batch, { veto: "context" });
  same(refused, before, "Python blocked");
  assert.deepEqual(
    codes(refused),
    ids.map((id) => [id, REFUSED]),
  );
  assert.equal(refused.stdout.split("action: ").length - 1, ids.length);
}

void test("a keyed step that TypeScript cannot answer stops the batch before any write", (t) => {
  // capability: keyed writes require flock
  if (!flock) return t.skip("keyed writes require flock");
  const box = makeBox(t);
  const cases: Record<string, Prepare> = {
    "ledger is a directory": ledgerDirectory,
    [COMMAND_DEFERS]: afterPython((at) => {
      expire(at);
      ledgerDirectory(at);
    }),
    "lock is a directory": inStore(({ lock }) => fs.mkdirSync(lock)),
    "lock is a link": inStore(({ lock }) => fs.symlinkSync("missing", lock)),
    "lock cannot be opened": inStore(({ lock }) => fs.writeFileSync(lock, "", { mode: 0o400 })),
    "lock cannot be read": inStore(({ lock }) => fs.writeFileSync(lock, "", { mode: 0o200 })),
    "ledger lock is no database": brokenLedgerLock,
    "store cannot hold a lock": ({ store }) => fs.mkdirSync(store, { mode: 0o500 }),
    "store is a link": ({ store, cwd }) => fs.symlinkSync(cwd, store),
    "store cannot hold a receipt": inStore(({ store, lock }) => {
      fs.writeFileSync(lock, "", { mode: 0o600 });
      fs.chmodSync(store, 0o500);
    }),
    "receipt is a dangling link": inStore(({ receipt }) => fs.symlinkSync("missing", receipt)),
    "valid receipt, and its lock cannot be created": afterPython(({ store, lock }) => {
      fs.rmSync(lock);
      fs.chmodSync(store, 0o500);
    }),
    "ledger lock is a directory": ({ ledger }) => fs.mkdirSync(ledger + ".write.lock.sqlite"),
  };
  for (const [name, prepare] of Object.entries(cases)) {
    t.diagnostic(name);
    // The earlier step can run in every case, so only the keyed one stops the batch.
    const usesLedger = name.startsWith("ledger") || prepare === cases[COMMAND_DEFERS];
    const first = usesLedger ? query(1, "severity") : log(1);
    assertBlocked(box, prepare, [first, keyed(2)], [1, 2]);
  }
  // The keyed step first, then a write that must not run after its refusal.
  const { "lock is a directory": lock } = cases;
  assert.ok(lock !== undefined);
  assertBlocked(box, lock, [keyed(2), log(3)], [2, 3]);
  assertBlocked(box, brokenLedgerLock, [keyed(2), log(3)], [2, 3]);
  assertBlocked(box, brokenLedgerLock, [query(1, "severity"), keyed(2)], [1, 2]);
  // A null id asks for a reply. A missing id does not.
  assertBlocked(box, lock, [log(null), log(undefined), keyed(2)], [null, 2]);
});

void test("a single keyed call refused under the veto creates no store and no lock", (t) => {
  // capability: keyed writes require flock
  if (!flock) return t.skip("keyed writes require flock");
  const box = makeBox(t);
  for (const prepare of [
    ledgerDirectory,
    brokenLedgerLock,
    inStore(({ receipt }) => fs.symlinkSync("missing", receipt)),
  ]) {
    reset(box, prepare);
    const before = files(box.root);
    const run = runTs(box, keyed(), { veto: "context" });
    assert.equal((JSON.parse(run.stdout) as Reply).error?.code, REFUSED);
    assert.deepEqual(run.files, before);
  }
  // With Python allowed too, a ledger lock that can never be taken hands the call on untouched.
  reset(box, brokenLedgerLock);
  const before = files(box.root);
  const open = runTs(box, keyed());
  assert.deepEqual([open.stdout, open.files], [DEFER, before]);
});

void test("a query that defers while it runs discards the replies before it", (t) => {
  const box = makeBox(t);
  const severity = query(5, "severity");
  const null_ = query(6, "history", "--ledger", "/dev/null");
  assertBlocked(box, ledgerDirectory, [severity, query(6, "history")], [5, 6]);
  assertBlocked(box, () => {}, [severity, null_], [5, 6]);
  assertBlocked(box, () => {}, [null_, severity], [6, 5]);
  // A step that defers from its arguments alone is found before any query runs.
  const run = runTs(box, [null_, query(7, "surface", "--unknown")], { veto: "context" });
  assert.ok(run.stdout.includes("deferred to Python (surface)"), run.stdout);
});

function assertLikePython(box: Box, prepare: Prepare, batch: unknown, label: string) {
  reset(box, prepare);
  const python = runPython(box, batch);
  for (const veto of [undefined, "context"] as const) {
    reset(box, prepare);
    const run = runTs(box, batch, veto === undefined ? {} : { veto });
    assert.deepEqual(run, python, `${label} ${veto ?? "open"}`);
  }
}

void test("a batch that TypeScript answers matches Python in replies and written files", (t) => {
  // capability: keyed writes require flock
  if (!flock) return t.skip("keyed writes require flock");
  const box = makeBox(t);
  const cases: Record<string, Prepare> = {
    "no receipt": () => {},
    "store is a file": ({ store }) => fs.writeFileSync(store, ""),
    "valid receipt": afterPython(ledgerDirectory),
    "expired receipt": afterPython(expire),
    "damaged receipt": inStore(({ receipt }) =>
      fs.writeFileSync(receipt, "{truncated", { mode: 0o600 }),
    ),
    // No result was recorded: the outcome is unknown, however old the receipt is.
    "interrupted receipt": afterPython((at) => {
      const { fingerprint, ledger } = JSON.parse(fs.readFileSync(at.receipt, "utf8")) as Record<
        string,
        string
      >;
      fs.writeFileSync(at.receipt, JSON.stringify({ fingerprint, ledger }));
      expire(at);
    }),
  };
  for (const [name, prepare] of Object.entries(cases)) {
    const other = name === "valid receipt" ? query(1, "severity") : log(1);
    assertLikePython(box, prepare, [other, keyed(2)], name);
    assertLikePython(box, prepare, [keyed(2), other], name + ", keyed first");
  }
});

const nodeHook = (code: string): string[] => [
  "--import",
  "data:text/javascript," + encodeURIComponent(code),
];
const pythonHook = (code: string) => `import runpy, subprocess, sys, uuid
${code}
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name="__main__")
`;

/** Runs `script` in both engines when the keyed step opens its lock, after the first step wrote. */
function atLock({ lock }: Box, script: string): Mode {
  const event = JSON.stringify([
    "/bin/sh",
    "-c",
    `test -s "$HOME/.config/agent-orchestration/ledger.jsonl" && echo hit >> hits; ${script}`,
  ]);
  return {
    node: nodeHook(`import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const open = fs.openSync, [shell, ...args] = ${event};
let done = false;
fs.openSync = (path, ...rest) => {
  if (!done && path === ${JSON.stringify(lock)}) {
    done = true;
    spawnSync(shell, args);
  }
  return open(path, ...rest);
};
syncBuiltinESMExports();`),
    python: pythonHook(`def event(name, args):
    if name == "open" and args[0] == ${JSON.stringify(lock)}:
        subprocess.run(${event})
sys.addaudithook(event)`),
  };
}

void test("a refused batch leaves no ledger cache behind", (t) => {
  const box = makeBox(t);
  const env = { ...box.env, XDG_CACHE_HOME: join(box.root, "cache") };
  // Past the cache's racy-stat window, so the archive's lines may be saved.
  const node = nodeHook("const now = Date.now; Date.now = () => now() + 10_000;");
  const prepare: Prepare = ({ root, store, lock, ledger }) => {
    fs.chmodSync(root, 0o700);
    fs.mkdirSync(store);
    fs.mkdirSync(lock);
    fs.writeFileSync(ledger + ".archive-0000000000000001", '{"event":"friction","ref":"x"}\n');
    fs.writeFileSync(ledger, "");
  };
  const now = "2026-12-31T10:00:00Z";
  const backlog = mutate(1, "backlog", ["--repo", "orchard", "--now", now]);
  const cached = (batch: unknown) => {
    reset(box, prepare);
    const run = runTs({ ...box, env }, batch, { veto: "context", node });
    return [run.stdout.includes('"status":0'), fs.existsSync(env.XDG_CACHE_HOME)];
  };
  assert.deepEqual(cached(backlog), [true, true]);
  assert.deepEqual(cached([backlog, keyed(2)]), [false, false]);
});

void test("a change at the lock, after the first write, is answered like Python or never repeated", (t) => {
  // capability: keyed writes require flock
  if (!flock) return t.skip("keyed writes require flock");
  const box = makeBox(t);
  const { ledger, receipt } = box;
  const batch = [log(1), keyed(2)];
  const both = (script: string) => {
    const mode = atLock(box, script);
    const empty: Prepare = () => fs.writeFileSync(ledger, "", { mode: 0o600 });
    reset(box, empty);
    const python = runPython(box, batch, mode);
    const runs = ([undefined, "context"] as const).map((veto) => {
      reset(box, empty);
      return runTs(box, batch, veto === undefined ? mode : { ...mode, veto });
    });
    for (const { files: seen } of [python, ...runs])
      assert.ok(seen.includes("/cwd/hits 600 hit\n"), "the event runs once\n" + seen.join("\n"));
    return { python, runs };
  };
  for (const script of [
    `rm ${ledger}`,
    `echo '{"fingerprint":"other"}' > ${receipt}`,
    `echo '{' > ${receipt}`,
  ]) {
    const { python, runs } = both(script);
    for (const run of runs) assert.deepEqual(run, python, script);
  }
  // TypeScript cannot answer these two. The first step stays, and Python does not get the batch.
  for (const [script, oracle, rows] of [
    [`rm ${ledger} && mkdir ${ledger}`, REFUSED, 0],
    [`ln -s missing ${receipt}`, undefined, 1],
  ] as const) {
    const { python, runs } = both(script);
    assert.deepEqual(codes(python), [
      [1, undefined],
      [2, oracle],
    ]);
    for (const run of runs) {
      assert.equal(run.status, 0);
      assert.equal(run.stderr, "");
      assert.deepEqual(codes(run), [
        [1, undefined],
        [2, -32603],
      ]);
      assert.ok(run.stdout.includes("action: check history before retrying"));
      assert.equal(run.files.join("").split('"event":"friction"').length - 1, rows);
    }
  }
});

void test("a step that wrote nothing does not commit its batch, whatever its method", (t) => {
  // capability: keyed writes require flock
  if (!flock) return t.skip("keyed writes require flock");
  const box = makeBox(t);
  const names = () => files(box.root).map((file) => file.split(" ")[0]);
  const empty = inStore(() => {});
  const mode = atLock(box, `mkdir ${box.lock}`);
  reset(box, empty);
  fs.mkdirSync(box.lock);
  const eventOnly = names();
  for (const first of [mutate(1, "severity", []), query(1, "severity")]) {
    const batch = [first, keyed(2)];
    reset(box, empty);
    assert.deepEqual(codes(runPython(box, batch, mode)), [
      [1, undefined],
      [2, REFUSED],
    ]);
    reset(box, empty);
    assert.equal(runTs(box, batch, mode).stdout, DEFER);
    assert.deepEqual(names(), eventOnly);
    reset(box, empty);
    assert.deepEqual(codes(runTs(box, batch, { ...mode, veto: "context" })), [
      [1, REFUSED],
      [2, REFUSED],
    ]);
    assert.deepEqual(names(), eventOnly);
  }
  // A keyed step that failed without a row still recorded its receipt, so its reply stands.
  const failed = mutate(
    1,
    "log",
    "--event friction --repo orchard --idempotency-key other".split(" "),
  );
  reset(box, empty);
  assert.deepEqual(codes(runTs(box, [failed, keyed(2)], mode)), [
    [1, undefined],
    [2, -32603],
  ]);
  assert.equal(names().filter((name) => name?.endsWith(".json") === true).length, 2);
});

const PLAN = `# Plan - p

## Current state
Owner thread: t-1

| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| a | Alpha | pendiente |  | no |  |  |  |  |

## History
`;
const withPlan: Prepare = ({ config }) => {
  fs.mkdirSync(join(config, "plans"));
  fs.writeFileSync(join(config, "plans/p.md"), PLAN);
  const prefixes = "{pending: [pendiente], needs-owner: [te necesita], blocked: [bloqueado], ";
  fs.appendFileSync(
    join(config, "assets.yaml"),
    `  board:\n    state_prefixes: ${prefixes}in-progress: [en curso], done: [hecho]}\n`,
  );
};
const withCheckout: Prepare = ({ cwd }) => {
  const git = (...args: string[]) => {
    const who = ["-c", "user.name=f", "-c", "user.email=f@example.invalid"];
    const done = spawnSync("git", ["-C", cwd, ...who, ...args], { encoding: "utf8" });
    assert.equal(done.status, 0, done.stderr);
  };
  git("init", "-q", "-b", "main");
  for (const text of ["a", "b"]) {
    fs.writeFileSync(join(cwd, "f.txt"), text);
    git("add", "f.txt");
    git("commit", "-qm", text);
  }
};
const scope = (id: number) => {
  const author = "--author claude:claude-opus-5-5@high --author-role implementer";
  return mutate(id, "scope", `--base HEAD~1 --ref item-7 ${author}`.split(" "));
};
const item = (id: number) =>
  mutate(id, "item", [
    "p",
    "a",
    ..."--no-needs-owner --now 2026-12-31T10:00:00Z".split(" "),
    "--state",
    "en curso",
  ]);

void test("a batch whose later step could defer after a write goes to Python whole", (t) => {
  const box = makeBox(t);
  const selected = "--event select --ref item-7 --repo orchard --provider p --model m".split(" ");
  const elsewhere = [...row, "--ledger", "page.json"];
  const cases: Record<string, [Prepare, unknown[]]> = {
    "a row decides the identity of scope": [withCheckout, [log(1), scope(2)]],
    "a row that backlog cannot read": [
      () => {},
      [
        mutate(1, "log", "--event friction --ref item-7 --note n --repo huerto-ñ".split(" ")),
        query(2, "backlog", "--repo", "orchard"),
      ],
    ],
    "scope with a damaged ledger lock": [
      (at) => {
        withCheckout(at);
        brokenLedgerLock(at);
      },
      [snapshot(1), scope(2)],
    ],
    "scope first, with a damaged ledger lock": [
      (at) => {
        withCheckout(at);
        brokenLedgerLock(at);
      },
      [scope(1), snapshot(2)],
    ],
    "item in a read-only plans folder": [
      (at) => {
        withPlan(at);
        fs.chmodSync(join(at.config, "plans"), 0o500);
      },
      [snapshot(1), item(2)],
    ],
    "a query after a row": [() => {}, [log(1), query(2, "history", "--last", "1")]],
    "a step after a snapshot": [() => {}, [snapshot(1), query(2, "severity")]],
    "a row in a file that a later step reads": [
      () => {},
      [mutate(1, "log", elsewhere), query(2, "severity")],
    ],
    "a row of another event": [() => {}, [mutate(1, "log", selected), query(2, "severity")]],
    "a row whose event is given twice": [
      () => {},
      [mutate(1, "log", [...row, "--event", "select"]), query(2, "severity")],
    ],
    "a row for the repository of the checkout": [
      withCheckout,
      [mutate(1, "log", [...row, "--repo", ""]), log(2)],
    ],
  };
  for (const [name, [prepare, batch]] of Object.entries(cases)) {
    t.diagnostic(name);
    assertBlocked(box, prepare, batch, [1, 2]);
    reset(box, prepare);
    // The oracle answers the whole batch: no step is left with an internal error.
    assert.deepEqual(codes(runPython(box, batch)), [
      [1, undefined],
      [2, undefined],
    ]);
  }
});

void test("rows of one batch follow each other only where every one of them can be written", (t) => {
  const box: Box = makeBox(t);
  const rows = [log(1), log(2), query(3, "severity")];
  const folder = (mode: number): Prepare => {
    return (at) => {
      reset(at, () => {});
      assert.ok(runPython(at, log(1)).stdout.includes('"status":0'));
      fs.chmodSync(at.config, mode);
    };
  };
  const rotates: Prepare = ({ config }) =>
    fs.appendFileSync(join(config, "assets.yaml"), "  ledger:\n    rotate_bytes: 1\n");
  assertLikePython(box, () => {}, rows, "new ledger");
  assertLikePython({ ...box, umask: 0o027 }, () => {}, rows, "new ledger with another umask");
  assertLikePython(box, folder(0o700), rows, "old ledger");
  assertLikePython(box, rotates, rows, "the second row rotates the ledger");
  assertLikePython(box, () => {}, [query(1, "severity"), snapshot(2)], "snapshot last");
  // The second row could have to rotate the ledger, which a read-only folder does not allow.
  assertBlocked(box, folder(0o500), rows, [1, 2, 3]);
  // The first row would make a ledger that the second cannot open.
  assertBlocked({ ...box, umask: 0o277 }, () => {}, rows, [1, 2, 3]);
});

void test("the check ahead of a batch takes no row id from the run", (t) => {
  const box = makeBox(t);
  const mode: Mode = {
    node: nodeHook(`import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
let next = 0;
const id = () => "00000000-0000-4000-8000-" + String(++next).padStart(12, "0");
crypto.randomUUID = id;
globalThis.crypto.randomUUID = id;
syncBuiltinESMExports();`),
    python: pythonHook(`import itertools
count = itertools.count(1)
uuid.uuid4 = lambda: uuid.UUID("00000000-0000-4000-8000-%012d" % next(count))`),
  };
  // `log` takes no `--now` beside a key, so only the clock of the rows is left out.
  const written = () => fs.readFileSync(box.ledger, "utf8").replaceAll(clock, "TS");
  const other = mutate(2, "log", [...row, "--idempotency-key", "other"]);
  const batches = [log(1), [log(1), query(2, "severity")], [log(1), log(2)]];
  if (flock) batches.push([keyed(1), log(2)], [keyed(1), other], [log(1), keyed(2)]);
  for (const batch of batches) {
    reset(box, () => {});
    const python = runPython(box, batch, mode);
    const rows = written();
    assert.ok(rows.includes('"idempotency_key":"00000000000040008000000000000001"'), rows);
    reset(box, () => {});
    assert.deepEqual(runTs(box, batch, mode), python);
    assert.equal(written(), rows);
  }
});

void test("a request beyond the parser range is refused when only the process blocks Python", (t) => {
  const box = makeBox(t);
  reset(box, () => {});
  const before = files(box.root);
  const run = runTs(box, "[".repeat(20_000) + "]".repeat(20_000), { veto: "process" });
  const { id, error } = JSON.parse(run.stdout) as Reply;
  assert.deepEqual([id, error?.code, run.files], [null, REFUSED, before]);
});

void test("the command line fails when a step defers after an earlier write", (t) => {
  // capability: keyed writes require flock
  if (!flock) return t.skip("keyed writes require flock");
  const box = makeBox(t);
  reset(box, () => {});
  const { node = [] } = atLock(box, `mv ${box.ledger} moved && mkdir ${box.ledger}`);
  const run = spawnSync(process.execPath, [...node, cli, "--rpc"], {
    cwd: box.cwd,
    env: { ...box.env, AO_NO_DAEMON: "1", AO_ALLOW_PYTHON: "0" },
    input: JSON.stringify([log(1), keyed(2)]),
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.deepEqual(codes(finished(box, run)), [
    [1, undefined],
    [2, -32603],
  ]);
  assert.equal(run.status, 1);
  assert.equal(fs.readFileSync(join(box.cwd, "moved"), "utf8").split("\n").length, 2);
});
