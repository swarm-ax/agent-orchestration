import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Socket } from "node:net";
import process from "node:process";
import test, { type TestContext } from "node:test";

import { client, direct, isolate, mutation, query } from "../tooling/daemon-fixture.ts";
import { burst, overheadLimitMs, hostFsyncPairMs } from "../tooling/daemon-perf-bench.ts";
import { runtimePath, socketPath } from "./daemon-client.ts";

function write(dir: string, index: number, name = "ledger") {
  return mutation(dir + "/" + name)
    .replace("test-write", "write-" + index)
    .replace("sample", "row-" + index);
}

function fixture(t: TestContext, durable = true) {
  const setup = isolate(t);
  const { dir } = setup;
  writeFileSync(
    dir + "/assets.yaml",
    "preferences:\n  daemon:\n    mode: on\n    group_commit_ms: 25\n    durability: " +
      (durable ? "on" : "off") +
      "\n",
  );
  return setup;
}

function rows(dir: string, name = "/ledger") {
  return readFileSync(dir + name, "utf8")
    .trim()
    .split("\n")
    .map((line) => (JSON.parse(line) as { ref: string }).ref);
}

const timeout = () => ({ signal: AbortSignal.timeout(20000) });

function barrier(dir: string) {
  const path = dir + "/skills/agent-orchestration/scripts/orch_group.py";
  writeFileSync(
    path,
    readFileSync(path, "utf8").replace(
      "    def sync(self):",
      `    def sync(self):
        if self.files and os.path.exists(os.environ["HOME"] + "/armed"):
            import socket
            open(os.environ["HOME"] + "/pid", "w").write(str(os.getpid()))
            with socket.socket(socket.AF_UNIX) as gate:
                gate.settimeout(15)
                gate.connect(os.environ["HOME"] + "/barrier")
                gate.recv(1)`,
    ),
  );
}

async function crash(t: TestContext, worker: boolean) {
  const { dir, start } = fixture(t);
  process.env.AO_DAEMON_BACKEND = "python";
  barrier(dir);
  const gate = createServer();
  gate.listen(dir + "/barrier");
  t.after(() => {
    gate.close();
  });
  await once(gate, "listening", timeout());
  const child = start("60", "0");
  await once(child.stdout, "data", timeout());
  const { remote } = await client(dir);
  const health = await remote(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "daemon.health" }));
  assert.ok(health !== undefined);
  const pid = (JSON.parse(health) as { result: { worker_pid: number } }).result.worker_pid;
  assert.ok((await remote(write(dir, 128)))?.includes('"status":0') === true);
  const connected = once(gate, "connection", timeout());
  writeFileSync(dir + "/armed", "");
  const batch = Array.from({ length: 128 }, (_, i) => write(dir, i));
  const pending = Promise.all(batch.map((raw) => remote(raw)));
  const socket = (await connected)[0] as Socket;
  const closed = once(child, "close", timeout());
  try {
    assert.ok(rows(dir).length > 1);
    if (worker) process.kill(pid, "SIGKILL");
    else {
      const exit = once(child, "exit", timeout());
      child.kill("SIGKILL");
      await exit;
    }
  } finally {
    socket.end();
  }
  await closed;
  const replies = await pending;
  assert.ok(replies.every((reply) => reply === undefined));
  const restarted = start("60", "0");
  await once(restarted.stdout, "data", timeout());
  assert.ok((await remote(query(1)))?.includes('"status":0') === true);
  assert.ok(rows(dir).includes("row-128"));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  const retries = direct("[" + batch.join(",") + "]");
  assert.equal(retries.split('"status":0').length - 1, 128);
  assert.deepEqual(rows(dir).sort(), Array.from({ length: 129 }, (_, i) => "row-" + i).sort());
  const done = once(restarted, "close", timeout());
  restarted.kill();
  await done;
  assert.ok(!existsSync(socketPath()) && !existsSync(runtimePath(socketPath())));
}

for (let i = 0; i < Number(process.env.AO_CHAOS_RUNS ?? 2); i++) {
  await test("SIGKILL before sync, retry all 128 writers " + i, async (t) => crash(t, i % 2 === 1));
}

await test("a killed fallback worker of a durable TypeScript daemon acknowledges nothing", async (t) => {
  const { dir, start } = fixture(t);
  barrier(dir);
  const gate = createServer();
  gate.listen(dir + "/barrier");
  t.after(() => {
    gate.close();
  });
  await once(gate, "listening", timeout());
  const child = start();
  await once(child.stdout, "data", timeout());
  const { remote } = await client(dir);
  const connected = once(gate, "connection", timeout());
  writeFileSync(dir + "/armed", "");
  const pending = remote(write(dir, 0));
  const socket = (await connected)[0] as Socket;
  const worker = Number(readFileSync(dir + "/pid", "utf8"));
  assert.notEqual(worker, child.pid);
  process.kill(worker, "SIGKILL");
  assert.ok((await pending)?.includes("Lane 2 worker exited") === true);
  socket.destroy();
  rmSync(dir + "/armed");
  assert.deepEqual(rows(dir), ["row-0"]);
  assert.ok((await remote(write(dir, 0)))?.includes('"status":0') === true);
  assert.deepEqual(rows(dir), ["row-0"]);
});

const tsSyncHook = `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const rawDir = process.env.AO_SYNC_DIR, dir = fs.realpathSync(rawDir), name = process.env.AO_SYNC_LEDGER;
const files = new Set([dir + "/" + name, rawDir + "/" + name]);
const idemDirs = new Set([dir + "/.idempotency", rawDir + "/.idempotency"]);
const prefixes = [dir + "/.idempotency/", rawDir + "/.idempotency/"];
const { openSync, closeSync, fsyncSync, readSync, statSync, writeSync } = fs;
const fds = new Map();
let ledgerBytes = 0, ledgerRows = 0;
const countRows = () => {
  const st = statSync(dir + "/" + name, { throwIfNoEntry: false });
  if (!st || st.size <= ledgerBytes) return ledgerRows;
  const fd = openSync(dir + "/" + name, "r");
  try {
    const buf = Buffer.allocUnsafe(st.size - ledgerBytes);
    const got = readSync(fd, buf, 0, buf.length, ledgerBytes);
    for (let i = 0; i < got; i++) if (buf[i] === 10) ledgerRows++;
    ledgerBytes += got;
  } finally { closeSync(fd); }
  return ledgerRows;
};
const logFd = openSync(dir + "/fsync-log", "a");
fs.openSync = (p, ...rest) => {
  const fd = openSync(p, ...rest);
  fds.set(fd, String(p));
  return fd;
};
fs.closeSync = (fd) => { fds.delete(fd); return closeSync(fd); };
fs.fsyncSync = (fd) => {
  const res = fsyncSync(fd);
  const p = fds.get(fd);
  if (p !== undefined) {
    if (files.has(p)) writeSync(logFd, "ledger:" + countRows() + "\\n");
    else if (idemDirs.has(p)) writeSync(logFd, "dir:.idempotency\\n");
    else if (p.endsWith(".json")) {
      const pre = prefixes.find((x) => p.startsWith(x));
      if (pre !== undefined) writeSync(logFd, "receipt:" + p.slice(pre.length) + "\\n");
    }
  }
  return res;
};
syncBuiltinESMExports();`;

for (const backend of ["python", ""])
  await test(`128 concurrent keyed writers all commit durably, backend=${backend || "default"}`, async (t) => {
    const { dir, start } = fixture(t);
    process.env.AO_DAEMON_BACKEND = backend;
    const bridge = dir + "/engine/bridge.py";
    const preload = `
real_sync = os.fsync
def trace_sync(fd):
    info = os.fstat(fd)
    home = os.environ["HOME"]
    ledger = os.path.join(home, "ledger")
    idem = os.path.join(home, ".idempotency")
    log = os.path.join(home, "fsync-log")
    if os.path.exists(ledger) and os.path.samestat(os.stat(ledger), info):
        with open(ledger, "r", encoding="utf-8") as handle:
            count = len([line for line in handle if line.strip()])
        with open(log, "a", encoding="utf-8") as out:
            out.write(f"ledger:{count}\\n")
    elif os.path.exists(idem) and os.path.samestat(os.stat(idem), info):
        with open(log, "a", encoding="utf-8") as out:
            out.write("dir:.idempotency\\n")
    elif os.path.isdir(idem):
        for name in os.listdir(idem):
            if not name.endswith(".json"):
                continue
            target = os.path.join(idem, name)
            if os.path.exists(target) and os.path.samestat(os.stat(target), info):
                with open(log, "a", encoding="utf-8") as out:
                    out.write(f"receipt:{name}\\n")
                break
    real_sync(fd)
os.fsync = trace_sync
`;
    writeFileSync(
      bridge,
      readFileSync(bridge, "utf8").replace("def main():", preload + "\ndef main():"),
    );
    if (backend === "") {
      process.env.AO_SYNC_DIR = dir;
      process.env.AO_SYNC_LEDGER = "ledger";
      process.env.NODE_OPTIONS = "--import=data:text/javascript," + encodeURIComponent(tsSyncHook);
    }
    const child = start();
    await once(child.stdout, "data", timeout());
    const elapsed = await burst(dir, await client(dir), 0);
    const expected = Array.from({ length: 128 }, (_, i) => "burst-row-0-" + i);
    assert.deepEqual(rows(dir).sort(), expected.sort());
    assert.equal(existsSync(dir + "/fsync-log"), true, "expected durable fsync barrier log");
    const events = readFileSync(dir + "/fsync-log", "utf8")
      .trim()
      .split("\n");
    const receipts = new Set(events.filter((e) => e.startsWith("receipt:")));
    const ledgerCounts = events
      .filter((e) => e.startsWith("ledger:"))
      .map((e) => Number(e.slice("ledger:".length)));
    assert.equal(receipts.size, 128, "every receipt must be fsynced before reply");
    assert.equal(Math.max(0, ...ledgerCounts), 128, "final ledger sync must cover all 128 rows");
    assert.ok(events.includes("dir:.idempotency"), "receipt directory must be fsynced");
    t.diagnostic(
      `burst ${elapsed.toFixed(1)} ms, overhead limit ${overheadLimitMs(hostFsyncPairMs(dir))} ms`,
    );
  });

await test("128 concurrent keyed writes sync in TypeScript before each reply, without Python", async (t) => {
  const { dir: rawDir, start } = fixture(t);
  const dir = realpathSync(rawDir);
  process.env.HOME = dir;
  process.env.XDG_RUNTIME_DIR = dir;
  process.env.AGENT_ORCHESTRATION_ASSETS = dir + "/assets.yaml";
  process.env.TMPDIR = dir;
  mkdirSync(dir + "/bin");
  writeFileSync(dir + "/bin/python3", `#!/bin/sh\ntouch '${dir}/python-ran'\nexit 97\n`);
  chmodSync(dir + "/bin/python3", 0o755);
  process.env.PATH = `${dir}/bin:${process.env.PATH ?? ""}`;
  process.env.AO_ALLOW_PYTHON = "0";
  process.env.AO_SYNC_DIR = dir;
  process.env.AO_SYNC_LEDGER = "ledger.jsonl";
  process.env.NODE_OPTIONS = "--import=data:text/javascript," + encodeURIComponent(tsSyncHook);
  const child = start();
  await once(child.stdout, "data", timeout());
  const { remote } = await client(dir);
  const early: string[] = [];
  const tracePath = dir + "/fsync-log";
  const ledgerPath = dir + "/ledger.jsonl";
  let traceOff = 0,
    traceTail = "",
    ledgerOff = 0,
    ledgerTail = "",
    eventCount = 0,
    lastDirAt = -1,
    totalRows = 0;
  const receiptAt = new Map<string, number>();
  const ledgerEvents: { idx: number; count: number }[] = [];
  const rowIndex = new Map<string, number>();
  const readDelta = (path: string, offset: number, tail: string): [number, string, string[]] => {
    if (!existsSync(path)) return [offset, tail, []];
    const fd = openSync(path, "r");
    try {
      const size = fstatSync(fd).size;
      if (size <= offset) return [offset, tail, []];
      const buf = Buffer.allocUnsafe(size - offset);
      const got = readSync(fd, buf, 0, buf.length, offset);
      const parts = (tail + buf.subarray(0, got).toString("utf8")).split("\n");
      return [offset + got, parts.pop() ?? "", parts];
    } finally {
      closeSync(fd);
    }
  };
  const refresh = () => {
    let lines: string[];
    [traceOff, traceTail, lines] = readDelta(tracePath, traceOff, traceTail);
    for (const line of lines) {
      const idx = eventCount++;
      if (line.startsWith("receipt:")) receiptAt.set(line.slice(8), idx);
      else if (line === "dir:.idempotency") lastDirAt = idx;
      else if (line.startsWith("ledger:")) ledgerEvents.push({ idx, count: Number(line.slice(7)) });
    }
    [ledgerOff, ledgerTail, lines] = readDelta(ledgerPath, ledgerOff, ledgerTail);
    for (const line of lines) {
      if (line !== "") rowIndex.set((JSON.parse(line) as { ref: string }).ref, ++totalRows);
    }
  };
  await Promise.all(
    Array.from({ length: 128 }, async (_, i) => {
      const digest = await crypto.subtle.digest("SHA-256", Buffer.from("write-" + i));
      const name = Buffer.from(digest).toString("hex");
      const argv = `--event friction --ref row-${i} --note note --repo orchard`;
      const params = { command: "log", argv: [...argv.split(" "), "--idempotency-key=write-" + i] };
      const request = { jsonrpc: "2.0", id: i, method: "mutate", cwd: dir, params };
      const reply = await remote(JSON.stringify(request), undefined, 20_000);
      // Read new bytes now: a sync that follows the reply must not count, even before the last reply.
      refresh();
      const own = receiptAt.get(`${name}.json`) ?? -1;
      const stored = `${dir}/.idempotency/${name}.json`;
      const receipt = existsSync(stored) ? readFileSync(stored, "utf8") : "";
      const row = rowIndex.get("row-" + i) ?? 0;
      const ledger = ledgerEvents.find((e) => e.count >= row)?.idx ?? -1;
      const synced = row > 0 && ledger >= 0 && own > ledger;
      if (reply?.includes('"status":0') !== true || !receipt.includes('"result"') || !synced)
        early.push(`${i}: ${reply ?? "lost"} row=${row} ledger=${ledger} receipt=${own}`);
      else if (lastDirAt <= own) early.push(`${i}: directory`);
    }),
  );
  assert.deepEqual(early, []);
  assert.equal(new Set(rows(dir, "/ledger.jsonl")).size, 128);
  assert.equal(existsSync(dir + "/python-ran"), false);
});

await test("the bench rejects a missing or invalid round count before measuring", () => {
  for (const args of [["--rounds", "0"], ["--rounds", "abc"], ["--rounds"], ["--rounds", "1.5"]]) {
    const result = spawnSync(
      process.execPath,
      ["tooling/daemon-perf-bench.ts", ...args, "--check"],
      {
        encoding: "utf8",
        timeout: 20000,
      },
    );
    assert.notEqual(result.status, 0, args.join(" "));
    assert.ok(result.stderr.includes("action: pass --rounds"), result.stderr);
  }
});

await test("local append completes while a durable group is waiting to sync", async (t) => {
  const { dir, start } = fixture(t);
  process.env.AO_DAEMON_BACKEND = "python";
  barrier(dir);
  const gate = createServer();
  gate.listen(dir + "/barrier");
  t.after(() => {
    gate.close();
  });
  await once(gate, "listening", timeout());
  const child = start();
  await once(child.stdout, "data", timeout());
  const { remote } = await client(dir);
  const connected = once(gate, "connection", timeout());
  writeFileSync(dir + "/armed", "");
  const first = remote(write(dir, 0));
  const socket = (await connected)[0] as Socket;
  try {
    assert.ok(direct(write(dir, 1)).includes('"status":0'));
  } finally {
    socket.end();
  }
  assert.ok((await first)?.includes('"status":0') === true);
  assert.deepEqual(rows(dir), ["row-0", "row-1"]);
});

for (const durable of [true, false]) {
  await test(
    "count file and directory barriers and isolate errors, durable=" + String(durable),
    (t) => {
      const { dir } = fixture(t, durable);
      const bridge = dir + "/engine/bridge.py";
      const preload = `
real_sync = os.fsync
def count(fd):
    for name in ("ledger", "fail", "other", "."):
        path = os.path.join(os.environ["HOME"], name)
        if os.path.exists(path) and os.path.samestat(os.stat(path), os.fstat(fd)):
            print(name, file=sys.stderr)
            if name == "fail":
                raise OSError("forced")
    real_sync(fd)
os.fsync = count
`;
      writeFileSync(
        bridge,
        readFileSync(bridge, "utf8").replace("def main():", preload + "\ndef main():"),
      );
      const bad = write(dir, 1).replace("write-1", "!");
      const requests = [
        write(dir, 0),
        bad,
        write(dir, 2),
        write(dir, 3, "fail"),
        write(dir, 4, "other"),
      ];
      const lines = requests.map((raw) => "null\t" + raw + "\n").join("");
      const input = durable ? requests.length + "\t" + lines : lines;
      const result = spawnSync(
        "python3",
        ["-I", bridge, "--serve", ...(durable ? ["--durable"] : [])],
        { input, encoding: "utf8", timeout: 10000 },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(
        result.stderr.trim().split("\n").filter(Boolean).sort(),
        durable ? [".", "fail", "ledger", "other"] : [],
      );
      const replies = result.stdout.trim().split("\n");
      assert.equal(replies.length, 5);
      for (const i of [0, 2, 4]) assert.ok(replies[i]?.includes('"status":0') === true);
      assert.equal(replies[1]?.includes("action: pass a 1"), durable);
      assert.ok(replies[3]?.includes(durable ? "action:" : '"status":0') === true);
      assert.deepEqual(rows(dir), ["row-0", "row-2"]);
    },
  );
}

await test("invalid group settings stop startup with one repair", async (t) => {
  const { dir, start } = fixture(t);
  for (const [key, value] of [
    ["group_commit_ms", "26"],
    ["durability", "maybe"],
  ] as const) {
    writeFileSync(
      dir + "/assets.yaml",
      "preferences:\n  daemon:\n    " + key + ": " + value + "\n",
    );
    const child = start();
    await once(child, "close", timeout());
    assert.equal(child.exitCode, 1);
    assert.equal(child.errors.trim().split("\n").length, 1);
    assert.ok(child.errors.includes("action: set preferences.daemon." + key));
  }
});

await test("only committed results publish and a failed sync cannot replay success", async (t) => {
  const { dir, start } = fixture(t);
  const bridge = dir + "/engine/bridge.py";
  const preload = `
real_sync = os.fsync
def fail_sync(fd):
    name = os.path.join(os.environ["HOME"], "broken")
    if os.path.exists(name) and os.path.samestat(os.stat(name), os.fstat(fd)):
        raise OSError("forced")
    real_sync(fd)
os.fsync = fail_sync
`;
  writeFileSync(
    bridge,
    readFileSync(bridge, "utf8").replace("def main():", preload + "\ndef main():"),
  );
  const child = start();
  await once(child.stdout, "data", timeout());
  const { remote } = await client(dir);
  const broken = write(dir, 1, "broken");
  const [first, error, last] = await Promise.all([
    remote(write(dir, 0)),
    remote(broken),
    remote(write(dir, 2)),
  ]);
  assert.ok(first?.includes('"status":0') === true && last?.includes('"status":0') === true);
  assert.ok(error?.includes("action:") === true);
  assert.equal(await remote(broken), error);
  const events = await remote(
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "daemon.events", params: { since_seq: 0 } }),
  );
  assert.ok(events?.includes('"next_seq":2') === true);
  assert.ok(direct(broken).includes('"status":0'));
  assert.equal(
    readFileSync(dir + "/broken", "utf8")
      .trim()
      .split("\n").length,
    1,
  );
});
