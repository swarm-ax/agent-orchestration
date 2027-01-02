import assert from "node:assert/strict";
import { once } from "node:events";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import process from "node:process";
import test, { type TestContext } from "node:test";

import {
  call,
  connecting,
  hashKey,
  log,
  needsPython,
  resolved,
  setup,
  traceSync,
  trapPython,
} from "../tooling/daemon-durable.fixture.ts";
import { client } from "../tooling/daemon-fixture.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../tooling/process-timeout.fixture.ts";
import { socketPath } from "./daemon-path.ts";

type State = "on" | "off" | "ilegible";
type Change = "sin cambio" | "on->off" | "off->on" | "lectura que falla";
type AssetsRoute = "absoluta" | "relativa+cwd";
type Shape = "suelta" | "lote" | "notificacion";
type Send = Awaited<ReturnType<typeof client>>["remote"];
type Verdict = "BARRIER" | "NO_BARRIER" | "FAIL_CLOSED";

type Reply = {
  id?: unknown;
  result?: { status: number };
  error?: { code: number; message: string };
};

const hook = `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const dir = process.env.AO_TEST_DIR, sync = fs.fsyncSync, open = fs.openSync;
fs.openSync = (p, ...rest) => {
  if (String(p) === dir + "/assets.yaml" && fs.existsSync(dir + "/assets-eio")) {
    fs.rmSync(dir + "/assets-eio", { force: true });
    throw Object.assign(new Error("EIO"), { code: "EIO" });
  }
  return open(p, ...rest);
};
fs.fsyncSync = (fd) => {
  const info = fs.fstatSync(fd);
  const idemDir = fs.statSync(dir + "/.idempotency", { throwIfNoEntry: false });
  if (info.ino === idemDir?.ino) fs.appendFileSync(dir + "/synced", "dir\\n");
  else if (info.isFile() && fs.existsSync(dir + "/.idempotency")) {
    for (const name of fs.readdirSync(dir + "/.idempotency")) {
      if (!name.endsWith(".json")) continue;
      const st = fs.statSync(dir + "/.idempotency/" + name, { throwIfNoEntry: false });
      if (st?.ino === info.ino) {
        fs.appendFileSync(dir + "/synced", "receipt:" + name + "\\n");
        break;
      }
    }
  }
  return sync(fd);
};
syncBuiltinESMExports();`;

const friction = "--event friction --ref demo --note note --repo orchard".split(" ");
let seq = 0;

function writeAssets(dir: string, state: State): void {
  if (state === "ilegible") writeFileSync(dir + "/assets.yaml", "- a\n");
  else
    writeFileSync(
      dir + "/assets.yaml",
      `preferences:\n  daemon:\n    mode: on\n    durability: ${state}\n# seq ${++seq}\n`,
    );
}

function expectedVerdict(clientState: State, daemonState: State, change: Change): Verdict {
  if (clientState === "ilegible" || change === "lectura que falla") return "FAIL_CLOSED";
  if (daemonState === "on" || clientState === "on" || change === "off->on") return "BARRIER";
  return "NO_BARRIER";
}

/** One cell through the real client. The change lands after its read and before its hello arrives. */
async function sendCell(
  dir: string,
  send: Send,
  clientState: State,
  change: Change,
  route: AssetsRoute,
  shape: Shape,
  key: string,
): Promise<string> {
  const relative = route === "relativa+cwd";
  const item = {
    jsonrpc: "2.0",
    ...(shape === "notificacion" ? {} : { id: 7 }),
    method: "mutate",
    params: { command: "log", argv: [...friction, "--idempotency-key=" + key] },
    ...(relative ? { cwd: dir + "/sub" } : {}),
  };
  const previous = process.cwd();
  const assets = process.env.AGENT_ORCHESTRATION_ASSETS;
  process.chdir(dir);
  if (relative) process.env.AGENT_ORCHESTRATION_ASSETS = "assets.yaml";
  try {
    const flip = () => {
      if (change === "on->off") writeAssets(dir, "off");
      else if (change === "off->on") writeAssets(dir, "on");
      else if (change === "lectura que falla") {
        writeAssets(dir, clientState === "on" ? "on" : "off");
        writeFileSync(dir + "/assets-eio", "");
      }
    };
    const declared = (hello: Record<string, unknown>) => {
      assert.equal(hello.durable, clientState === "ilegible" ? "error" : clientState);
      if (relative) {
        const ctx = hello.context as { env: Record<string, string> };
        assert.equal(ctx.env.AGENT_ORCHESTRATION_ASSETS, dir + "/assets.yaml");
      }
    };
    const raw = JSON.stringify(shape === "lote" ? [item] : item);
    const reply = await send(raw, connecting(flip, declared), PROCESS_HANG_TIMEOUT_MS);
    assert.ok(reply !== undefined, "the daemon answers");
    return reply.trim();
  } finally {
    process.chdir(previous);
    process.env.AGENT_ORCHESTRATION_ASSETS = assets;
  }
}

async function runDaemonMatrix(t: TestContext, daemonState: State): Promise<void> {
  const { dir, start } = resolved(t);
  cpSync("contracts", dir + "/engine/contracts", { recursive: true });
  mkdirSync(dir + "/sub");
  writeAssets(dir, daemonState);
  process.env.AO_ALLOW_PYTHON = "0";
  process.env.AO_TEST_DIR = dir;
  process.env.NODE_OPTIONS = "--import=data:text/javascript," + encodeURIComponent(hook);
  const child = start();
  await once(child.stdout, "data", { signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS) });
  const { remote } = await client(dir);
  const rowCount = () =>
    existsSync(dir + "/ledger.jsonl")
      ? readFileSync(dir + "/ledger.jsonl", "utf8")
          .trim()
          .split("\n")
          .filter(Boolean).length
      : 0;

  let index = 0;
  for (const clientState of ["on", "off", "ilegible"] as const) {
    for (const change of ["sin cambio", "on->off", "off->on", "lectura que falla"] as const) {
      for (const route of ["absoluta", "relativa+cwd"] as const) {
        for (const shape of ["suelta", "lote", "notificacion"] as const) {
          const label = `daemon=${daemonState} client=${clientState} change=${change} route=${route} shape=${shape}`;
          const verdict = expectedVerdict(clientState, daemonState, change);
          writeAssets(dir, clientState);
          rmSync(dir + "/synced", { force: true });
          rmSync(dir + "/assets-eio", { force: true });
          const beforeRows = rowCount();
          const raw = await sendCell(
            dir,
            remote,
            clientState,
            change,
            route,
            shape,
            `cell-${daemonState}-${++index}`,
          );
          const syncs = existsSync(dir + "/synced") ? readFileSync(dir + "/synced", "utf8") : "";
          if (verdict === "FAIL_CLOSED") {
            assert.equal(rowCount(), beforeRows, `${label}: wrote row on fail-closed`);
            assert.equal(syncs, "", `${label}: unexpected sync on fail-closed`);
            if (shape === "notificacion") {
              assert.equal(raw, "", `${label}: notification must be silent`);
            } else {
              const parsed = JSON.parse(raw) as Reply | Reply[];
              const reply = Array.isArray(parsed) ? parsed[0] : parsed;
              assert.equal(reply?.error?.code, -32000, `${label}: ${raw}`);
              const cause =
                clientState === "ilegible"
                  ? "expected a top-level mapping; action: make its top level a YAML mapping and retry"
                  : "could not read the file; action: restore read access to it and retry";
              assert.equal(
                reply.error.message,
                `Cannot verify durability: ${dir}/assets.yaml: ${cause}`,
                label,
              );
            }
          } else {
            assert.equal(rowCount(), beforeRows + 1, `${label}: expected 1 new row, raw=${raw}`);
            if (shape === "notificacion") {
              assert.equal(raw, "", `${label}: notification must be silent`);
            } else {
              const parsed = JSON.parse(raw) as Reply | Reply[];
              const reply = Array.isArray(parsed) ? parsed[0] : parsed;
              assert.equal(reply?.result?.status, 0, `${label}: ${raw}`);
            }
            if (verdict === "BARRIER") {
              assert.ok(syncs.includes("receipt:"), `${label}: missing receipt fsync (${syncs})`);
              assert.ok(syncs.includes("dir\n"), `${label}: missing dir fsync (${syncs})`);
            } else {
              assert.equal(syncs, "", `${label}: unexpected durable sync (${syncs})`);
            }
          }
        }
      }
    }
  }
}

for (const daemonState of ["on", "off", "ilegible"] as const) {
  await test(`closed durability matrix (72 cells): daemon=${daemonState}`, async (t) => {
    await runDaemonMatrix(t, daemonState);
  });
}

const batchAt = (items: Record<string, unknown>[], cwds: string[]) =>
  items.map((item, i) => ({ ...item, id: 7 + i, cwd: cwds[i % cwds.length] }));

await test("E01-E03: half-written R8 and durable EIO batches retry idempotently without duplicates", async (t) => {
  const { dir, ask, boot, rows } = await setup(t, "on");
  trapPython(dir);
  traceSync(dir);
  const sub = dir + "/sub";
  mkdirSync(sub);
  process.env.AO_ALLOW_PYTHON = "0";
  await boot();
  const lc = call("land-check", ["--ref", "demo", "--risk", "low", "--idempotency-key=lc1"]);
  const r8 = (await ask(batchAt([log("r8-k1"), lc], [dir, sub]))) as unknown as Reply[];
  assert.equal(r8[0]?.result?.status, 0);
  assert.equal(r8[1]?.error?.code, -32000);
  const idem = readdirSync(dir + "/.idempotency");
  assert.equal(idem.filter((n) => n.endsWith(".json")).length, 1);
  assert.equal(
    idem.some((n) => n.includes(hashKey("lc1"))),
    false,
  );
  assert.equal((await ask({ ...log("r8-k1"), cwd: dir })).result?.status, 0);
  const retry = (await ask(batchAt([log("r8-k1"), lc], [dir, sub]))) as unknown as Reply[];
  assert.equal(retry[0]?.result?.status, 0);
  assert.equal(retry[1]?.error?.code, -32000);
  assert.equal(rows(), 1);
  assert.equal((await ask({ ...log("r8-k1"), cwd: sub })).error?.code, -32000);
  assert.equal(rows(), 1);
  const marker = dir + "/fail-" + hashKey("e3-k2") + ".json";
  writeFileSync(marker, "");
  const eio = (await ask(batchAt([log("e3-k1"), log("e3-k2")], [dir, sub]))) as unknown as Reply[];
  assert.equal(eio[0]?.result?.status, 0);
  assert.ok(
    eio[1]?.error?.message.includes("restore storage access") === true,
    JSON.stringify(eio),
  );
  rmSync(marker);
  const rec = (await ask(batchAt([log("e3-k1"), log("e3-k2")], [dir, sub]))) as unknown as Reply[];
  assert.deepEqual(
    rec.map((r) => r.result?.status),
    [0, 0],
  );
  assert.equal(rows(), 3);
  assert.ok(
    readFileSync(dir + "/synced", "utf8").includes("receipt:" + hashKey("e3-k2") + ".json"),
  );
  assert.equal(existsSync(dir + "/python-ran"), false);
});

await test("F01-F02: simultaneous clients isolate veto state and deduplicate a shared durable key", async (t) => {
  const { dir, ask, boot, rows } = await setup(t, "on");
  traceSync(dir);
  await boot();
  const withVeto = connecting(
    () => undefined,
    (hello) => {
      const ctx = hello.context as { env: Record<string, string> };
      ctx.env = { ...ctx.env, AO_ALLOW_PYTHON: "0" };
    },
  );
  const [c1, c2] = await Promise.all([ask(log("f1-k1"), withVeto), ask(call("probe", []))]);
  assert.equal(c1.result?.status, 0, JSON.stringify(c1));
  assert.equal(c2.result?.status, 0, JSON.stringify(c2));
  assert.deepEqual((await ask(call("probe", []), withVeto)).error, {
    code: -32000,
    message: needsPython,
  });
  const [d1, d2] = await Promise.all([
    ask(log("f2-shared"), withVeto),
    ask(log("f2-shared"), withVeto),
  ]);
  assert.deepEqual([d1.result?.status, d2.result?.status], [0, 0]);
  assert.equal(rows(), 2);
  const syncs = readFileSync(dir + "/synced", "utf8");
  assert.ok(
    syncs.includes("receipt:" + hashKey("f2-shared") + ".json") && syncs.includes("dir\n"),
    syncs,
  );
});

await test("G01-G02: persistent UDS socket tracks live durability, corruption, recovery, and pins", async (t) => {
  const { dir, settings, boot, rows, remote } = await setup(t, "off");
  trapPython(dir);
  traceSync(dir);
  const sub = dir + "/sub";
  mkdirSync(sub);
  process.env.AO_ALLOW_PYTHON = "0";
  await boot();
  let greeting = "";
  await remote(
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "daemon.health" }),
    connecting(
      () => undefined,
      (hello) => {
        greeting = JSON.stringify(hello);
      },
    ),
    30_000,
  );
  const sock = createConnection(socketPath());
  t.after(() => sock.destroy());
  let buf = "";
  const nextLine = () =>
    new Promise<string>((resolve) => {
      const check = () => {
        const i = buf.indexOf("\n");
        if (i < 0) return false;
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        resolve(line);
        return true;
      };
      if (check()) return;
      const onData = (c: Buffer) => {
        buf += c.toString("utf8");
        if (check()) sock.off("data", onData);
      };
      sock.on("data", onData);
    });
  const send = async (req: unknown) => {
    sock.write(JSON.stringify(req) + "\n");
    return JSON.parse(await nextLine()) as Reply | Reply[];
  };
  sock.write(greeting + "\n");
  assert.ok((await nextLine()).includes('"result"'));
  assert.equal(((await send(log("g1-off"))) as Reply).result?.status, 0);
  assert.equal(readFileSync(dir + "/synced", "utf8").includes("receipt:"), false);
  settings("on", "# g1-on\n");
  assert.equal(((await send(log("g1-on"))) as Reply).result?.status, 0);
  assert.ok(
    readFileSync(dir + "/synced", "utf8").includes("receipt:" + hashKey("g1-on") + ".json"),
  );
  writeFileSync(dir + "/assets.yaml", "- a\n");
  assert.ok(
    ((await send(log("g1-bad"))) as Reply).error?.message.includes("Cannot verify durability") ===
      true,
  );
  settings("off", "# g1-rec\n");
  assert.equal(((await send(log("g1-rec"))) as Reply).result?.status, 0);
  assert.equal(rows(), 3);
  assert.deepEqual(
    (
      (await send(batchAt([log("g2-ok"), call("severity", [], "query")], [dir, sub]))) as Reply[]
    ).map((r) => r.result?.status),
    [0, 0],
  );
  settings("off", "  runtime:\n    slice_overrides:\n      severity: python\n");
  const pinnedBatch = (await send(
    batchAt([log("g2-no"), call("severity", [], "query")], [dir, sub]),
  )) as Reply[];
  assert.deepEqual(
    pinnedBatch.map((r) => r.error),
    [
      { code: -32000, message: needsPython },
      { code: -32000, message: needsPython },
    ],
  );
  assert.equal(rows(), 4);
  assert.equal(existsSync(dir + "/python-ran"), false);
});

await test("R1: abbreviated --idempotency-key forms enforce durability barrier and fail-closed", async (t) => {
  const { dir, settings, ask, boot, rows } = await setup(t, "off");
  const syncLog = dir + "/py-sync.log";
  renameSync(dir + "/engine/bridge.py", dir + "/engine/bridge_real.py");
  writeFileSync(
    dir + "/engine/bridge.py",
    `import builtins, os, pathlib, runpy, sys
log_path = ${JSON.stringify(syncLog)}
fds = {}
real_open, real_os_open, real_dup, real_fsync = builtins.open, os.open, os.dup, os.fsync
def note(line):
    with real_open(log_path, "a", encoding="utf-8") as fh:
        fh.write(line + "\\n")
def fd_path(fd):
    try:
        return os.readlink(f"/proc/self/fd/{fd}")
    except OSError:
        try:
            import fcntl
            return fcntl.fcntl(fd, 50, b"\\0" * 1024).split(b"\\0", 1)[0].decode("utf-8", "replace")
        except Exception:
            return fds.get(fd, "")
def track_os_open(path, *a, **kw):
    fd = real_os_open(path, *a, **kw)
    fds[fd] = os.fspath(path)
    return fd
def track_open(file, *a, **kw):
    fh = real_open(file, *a, **kw)
    if not isinstance(file, int):
        fds[fh.fileno()] = os.fspath(file)
    return fh
def track_dup(fd):
    dup = real_dup(fd)
    if fd in fds:
        fds[dup] = fds[fd]
    return dup
def track_fsync(fd):
    p = fd_path(fd)
    if p.endswith("/ledger.jsonl"):
        note("ledger")
    elif "/.idempotency/" in p:
        note("receipt:" + os.path.basename(p))
    elif p.endswith("/.idempotency"):
        note("dir")
    return real_fsync(fd)
os.open, builtins.open, os.dup, os.fsync = track_os_open, track_open, track_dup, track_fsync
note("durable=" + str("--durable" in sys.argv))
runpy.run_path(str(pathlib.Path(__file__).with_name("bridge_real.py")), run_name="__main__")
`,
  );
  await boot();
  settings("on");
  const abbrevCases: {
    label: string;
    req: Record<string, unknown>;
    oldHello?: boolean;
    status: number;
  }[] = [
    {
      label: "--idempotency-k=abb",
      req: call("log", [...friction, "--idempotency-k=abb"]),
      status: 0,
    },
    {
      label: "--idempotency=abb2",
      req: call("log", [...friction, "--idempotency=abb2"]),
      status: 0,
    },
    { label: "--id abb3", req: call("log", [...friction, "--id", "abb3"]), status: 0 },
    {
      label: "repeated --id=r1 --idempotency-k=r2",
      req: call("log", [...friction, "--id=r1", "--idempotency-k=r2"]),
      status: 0,
    },
    {
      label: "old-hello --idempotency-k=old",
      req: call("log", [...friction, "--idempotency-k=old"]),
      oldHello: true,
      status: 0,
    },
    {
      label: "land-check --i=lc1",
      req: { ...call("land-check", ["--ref", "demo", "--risk", "low", "--i=lc1"]), cwd: dir },
      status: 3,
    },
  ];
  for (const [idx, c] of abbrevCases.entries()) {
    writeFileSync(syncLog, "");
    const reply = await ask(
      c.req,
      c.oldHello === true
        ? connecting(
            () => undefined,
            (h) => {
              delete h.durable;
            },
          )
        : undefined,
    );
    assert.equal(reply.result?.status, c.status, `${c.label}: ${JSON.stringify(reply)}`);
    const synced = readFileSync(syncLog, "utf8");
    assert.ok(
      synced.includes("ledger\n") && synced.includes("receipt:") && synced.includes("dir\n"),
      `${c.label} missing fsync LRD: ${synced}`,
    );
    assert.equal(rows(), idx + 1, c.label);
  }
  const recsBefore = readdirSync(dir + "/.idempotency").filter((n) => n.endsWith(".json")).length;
  assert.equal(recsBefore, abbrevCases.length);
  writeFileSync(dir + "/assets.yaml", "- a\n");
  const bad = await ask(call("log", [...friction, "--idempotency-k=corrupt"]));
  assert.equal(bad.error?.code, -32000, JSON.stringify(bad));
  assert.ok(bad.error.message.includes("Cannot verify durability"), bad.error.message);
  assert.equal(rows(), abbrevCases.length);
  assert.equal(
    readdirSync(dir + "/.idempotency").filter((n) => n.endsWith(".json")).length,
    recsBefore,
  );
});
