import { chmodSync, existsSync, lstatSync, readdirSync, unlinkSync, watch } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { Readable } from "node:stream";

import {
  deadlineMs,
  directoryId,
  socketPath,
  runtimePath,
  tsDaemon,
  scriptsId,
  scriptsRoot,
  engineId,
  engineRoot,
  engineVersion,
} from "./daemon-checkout.ts";
import { rpcErrorReply } from "./daemon-error.ts";
import * as df from "./daemon-frames.ts";
import {
  LanePool,
  classifyLane,
  controlFrame,
  frame,
  matchesCaller,
  parseDaemonLimits,
  settings,
  shouldSplitLaneBatch,
  type Frame,
} from "./daemon-lanes.ts";
import { DaemonLedgerSessions, handleLedgerRpc, isLedgerRpc } from "./daemon-ledger-rpc.ts";
import { handleServiceRpc, isServiceRpc } from "./daemon-services-rpc.ts";
import { workerProcess } from "./daemon-worker.ts";

type RuntimeServices = import("./daemon-runtime-services.ts").DaemonRuntimeServices;
type EventBus = import("./daemon-events.ts").EventBus;

type Respond = (
  line: string,
  context: string,
  skew?: boolean,
  request?: Frame,
  signal?: AbortSignal,
  budget?: number,
  socketCwd?: string,
) => Promise<string>;
function splitBatch(items: unknown[]) {
  return (
    (!tsDaemon && shouldSplitLaneBatch(items)) ||
    items.some(isServiceRpc) ||
    items.some(isLedgerRpc)
  );
}

function isolated(request: unknown, ts: boolean): boolean {
  if (Array.isArray(request))
    return ts && request.some((item: unknown) => !Array.isArray(item) && isolated(item, ts));
  const lane = classifyLane(request);
  return lane === "slow-io" || (ts && lane === "mutate-fast");
}

function splitRefusal(request: (Frame | null)[], line: string) {
  if (!tsDaemon || !request.some((item) => item?.method === "mutate")) return undefined;
  const message = "Cannot split a mutation batch; action: use one cwd and valid RPC headers";
  return () => rpcErrorReply(request, "\t" + line, -32000, message);
}

function responder(
  path: string,
  worker: Awaited<ReturnType<typeof workerProcess>>,
  lanePool: LanePool,
  timer: NodeJS.Timeout,
  { events, services }: Pick<ListenArgs, "events" | "services">,
  dispatch: (line: string, batch: unknown, signal?: AbortSignal) => Promise<string>,
): Respond {
  return async (line, context, skew = false, request = frame(line), signal, budget, socketCwd) => {
    const header = { jsonrpc: "2.0", id: request.id ?? null };
    if (skew)
      return JSON.stringify({ ...header, error: { code: -32001, message: "VERSION_SKEW" } });
    if (Array.isArray(request) && request.length > 0) {
      timer.refresh();
      const reply = await df.dispatchBatch(
        line,
        request,
        context,
        socketCwd,
        (itemLine, item) => dispatch(itemLine, item, signal),
        splitBatch(request),
        splitRefusal(request, line),
      );
      events.committed(request, reply);
      return reply;
    }
    if (request.cwd !== undefined && !df.validCwd(request.cwd))
      return df.invalidCwdReply(request, line);
    if (df.isInvalidRequestHeader(request)) return df.invalidRequestReply;
    if (request.jsonrpc === "2.0" && request.method === "daemon.events") {
      return "id" in request
        ? JSON.stringify({
            ...header,
            ...(await events.reply(request.params, budget ?? deadlineMs, signal)),
          })
        : "";
    }
    timer.refresh();
    if (controlFrame(request)) {
      const counter = path + ".fallbacks";
      const result = {
        engine_version: engineVersion,
        engine_id: engineId,
        scripts_id: scriptsId,
        engine_root: engineRoot,
        pid: process.pid,
        worker_pid: worker.pid,
        worker_alive: worker.alive(),
        lane2_workers: lanePool.workerCount,
        services: request.method === "daemon.health" ? services.status() : undefined,
        fallbacks:
          request.method === "daemon.health"
            ? existsSync(counter)
              ? lstatSync(counter).size
              : 0
            : undefined,
      };
      return "id" in request ? JSON.stringify({ ...header, result }) : "";
    }
    const callerCwd = df.validCwd(request.cwd) ? request.cwd : socketCwd;
    const reply = await dispatch(df.withCwd(context, callerCwd) + "\t" + line, request, signal);
    events.committed(request, reply);
    return reply;
  };
}

// scriptc cannot pass a Socket as a Readable. Chunks go straight through, and pausing the
// result pauses the socket, so unread requests stay in the kernel buffer.
function readable(socket: Socket): Readable {
  const input = new Readable({
    read() {
      // The socket pushes; there is nothing to pull.
    },
  });
  input.on("pause", () => {
    socket.pause();
  });
  input.on("resume", () => {
    // Node emits "resume" a tick late, so the reader may have paused again.
    if (!input.isPaused()) socket.resume();
  });
  socket.on("data", (chunk: Buffer) => {
    input.push(chunk);
  });
  socket.on("end", () => {
    input.push(null);
  });
  socket.on("error", (error: Error) => {
    input.destroy(error);
  });
  socket.on("close", () => {
    input.destroy();
  });
  return input;
}

// scriptc 0.5.2 rejects native emitters in events.once, so subscribe on the emitter itself.
function spawned(child: import("node:child_process").ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    function done() {
      child.off("error", fail);
      resolve();
    }
    function fail(error: Error) {
      child.off("spawn", done);
      reject(error);
    }
    child.once("spawn", done);
    child.once("error", fail);
  });
}

function exited(child: import("node:child_process").ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    function done() {
      child.off("error", fail);
      resolve();
    }
    function fail(error: Error) {
      child.off("exit", done);
      reject(error);
    }
    child.once("exit", done);
    child.once("error", fail);
  });
}

function closing(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    function done() {
      server.off("error", fail);
      resolve();
    }
    function fail(error: Error) {
      server.off("close", done);
      reject(error);
    }
    server.once("close", done);
    server.once("error", fail);
  });
}

async function serve(
  socket: Socket,
  python: string | undefined,
  currentEngine: () => boolean,
  respond: Respond,
) {
  let context: string | undefined;
  let socketCwd: string | undefined;
  let acknowledge = false;
  const closed = new AbortController();
  socket.once("close", () => closed.abort());
  for await (const line of df.lines(readable(socket), df.maxRequest)) {
    const request = frame(line);
    if (context === undefined || request.method === "daemon.hello") {
      if (!currentEngine()) return;
      if (!matchesCaller(request, python)) {
        socket.end((await respond(line, "null", true, request)) + "\n");
        return;
      }
      context = JSON.stringify(request.context ?? null);
      socketCwd = df.validCwd(request.cwd) ? request.cwd : undefined;
    }
    const control = controlFrame(request);
    if (control) acknowledge = request.cwd !== undefined;
    const reply = await respond(line, context, false, request, closed.signal, undefined, socketCwd);
    if (reply || (acknowledge && !control)) socket.write(reply + "\n");
  }
}

export async function daemon(seconds?: string, httpPort?: string): Promise<number> {
  const config = await settings(true);
  const { idle, port, lane2MaxWorkers, lane2TimeoutMs } = parseDaemonLimits(
    config,
    seconds,
    httpPort,
  );
  const { EventBus, parseMaxWaiters } = await import("./daemon-events.ts");
  const { DaemonRuntimeServices } = await import("./daemon-runtime-services.ts");
  const events = new EventBus(config.capacity, parseMaxWaiters(process.env.AO_EVENT_MAX_WAITERS));
  const { DatabaseSync } = await import("node:sqlite");
  const path = socketPath();
  const lock = new DatabaseSync(path + ".lock.sqlite");
  try {
    lock.exec("BEGIN IMMEDIATE");
  } catch (error) {
    lock.close();
    const { sqliteCode } = await import("./projection/sqlite.ts");
    if (sqliteCode(error) === 5) {
      console.error(
        "daemon already running; action: use the existing daemon or stop it before restarting",
      );
      return 0;
    }
    throw error;
  }
  try {
    if (existsSync(path)) {
      if (!lstatSync(path).isSocket())
        throw new Error(`Expected a socket; action: move the non-socket file at ${path} and retry`);
      unlinkSync(path);
    }
    const runtime = runtimePath(path);
    // Only the socket lock holder may retire a crashed instance's discovery file.
    for (const file of [runtime, runtime + ".tmp"])
      if (lstatSync(file, { throwIfNoEntry: false })) unlinkSync(file);
    return await listen({
      path,
      idle,
      runtime,
      events,
      services: new DaemonRuntimeServices(undefined, process.env.AO_DAEMON_STATE_STORE),
      ledger: new DaemonLedgerSessions(),
      config,
      port,
      lane2MaxWorkers,
      lane2TimeoutMs,
    });
  } finally {
    lock.close();
  }
}

function changedDuringStartup(path: string): string | undefined {
  const stat = lstatSync(path);
  if (stat.ctimeMs >= performance.timeOrigin) {
    // mkdir can timestamp the parent later than the child. Still scan every source below.
    const cache =
      path === scriptsRoot && stat.isDirectory()
        ? lstatSync(path + "/__pycache__", { throwIfNoEntry: false })
        : undefined;
    if (cache?.isDirectory() !== true || cache.birthtimeMs < performance.timeOrigin) return path;
  }
  if (!stat.isDirectory()) return undefined;
  for (const name of readdirSync(path)) {
    if (name === "__pycache__") continue;
    const changed = changedDuringStartup(path + "/" + name);
    if (changed !== undefined) return changed;
  }
  return undefined;
}

function watchFailure(path: string, error: unknown) {
  const reason =
    error instanceof Error && "code" in error && error.code === "ENOSPC"
      ? "Source watch limit reached; action: raise fs.inotify.max_user_watches or set preferences.daemon.mode to off"
      : `${JSON.stringify(String(error))}; action: restart daemon --foreground`;
  return new Error(`${JSON.stringify(path)}: ${reason}`, { cause: error });
}

function watchSources(signal: AbortSignal, stop: () => void) {
  const paths = tsDaemon
    ? [engineRoot + "/src"]
    : [engineRoot + "/src", scriptsRoot, engineRoot + "/bridge.py"];
  const snapshots = new Map<string, string>();
  function snapshot(path: string) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat === undefined) return;
    snapshots.set(path, `${stat.ino}:${stat.size}:${stat.mtimeMs}`);
    if (stat.isDirectory())
      for (const name of readdirSync(path)) if (name !== "__pycache__") snapshot(path + "/" + name);
  }
  for (const path of paths) snapshot(path);
  function changed(path: string) {
    if (signal.aborted) return;
    console.error(`Source changed at ${JSON.stringify(path)}; action: restart daemon --foreground`);
    stop();
  }
  for (const path of paths) {
    try {
      const watcher = watch(path, { recursive: !path.endsWith("/bridge.py") }, (_, file) => {
        if (file !== null && file.split("/").includes("__pycache__")) return;
        const target = file === null || path.endsWith("/bridge.py") ? path : path + "/" + file;
        const stat = lstatSync(target, { throwIfNoEntry: false });
        const current = stat === undefined ? undefined : `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
        if (file === null || current !== snapshots.get(target)) changed(target);
      });
      signal.addEventListener("abort", () => watcher.close(), { once: true });
      watcher.on("error", (error) => {
        if (signal.aborted) return;
        console.error(watchFailure(path, error).message);
        stop();
      });
    } catch (error) {
      throw watchFailure(path, error);
    }
  }
  for (const path of paths) {
    const source = changedDuringStartup(path);
    if (source !== undefined) {
      changed(source);
      break;
    }
  }
}

type ListenArgs = {
  path: string;
  idle: number;
  runtime: string;
  events: EventBus;
  services: RuntimeServices;
  ledger: DaemonLedgerSessions;
  config: { delay: number; durable: boolean };
  port?: number | undefined;
  lane2MaxWorkers: number;
  lane2TimeoutMs: number;
};
async function listen(args: ListenArgs): Promise<number> {
  const { config } = args;
  const lanePool = new LanePool({
    maxWorkers: args.lane2MaxWorkers,
    timeoutMs: args.lane2TimeoutMs,
    durable: config.durable,
  });
  const clients = new Map<number, () => void>();
  const server = createServer();
  const sources = new AbortController();
  const stop = () => {
    args.events.close();
    void lanePool.close();
    sources.abort();
    if (!server.listening) return;
    server.close();
    setImmediate(() => {
      for (const destroy of clients.values()) destroy();
    });
  };
  let status = 0;
  // Node can throw synchronously while adding a recursive watch inside its callback.
  function uncaught(error: NodeJS.ErrnoException) {
    const watching = error.syscall === "watch";
    if (watching && sources.signal.aborted) return;
    if (!watching || error.code !== "ENOSPC") {
      status = 1;
      process.exitCode = 1;
    }
    console.error(
      watching
        ? watchFailure(error.path ?? engineRoot, error).message
        : `Daemon failed: ${JSON.stringify(String(error))}; action: restart daemon --foreground`,
    );
    stop();
  }
  process.on("uncaughtException", uncaught);
  process.on("SIGHUP", stop);
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  try {
    watchSources(sources.signal, stop);
    const dispatcher = await workerProcess(stop, config, tsDaemon);
    try {
      await runServer(server, dispatcher, lanePool, clients, stop, sources.signal, args);
    } finally {
      dispatcher.close();
      await Promise.all([
        lanePool.close(),
        dispatcher.child && dispatcher.alive() ? exited(dispatcher.child) : Promise.resolve(),
      ]);
    }
  } finally {
    stop();
    args.services.close();
    args.ledger.close();
    process.off("uncaughtException", uncaught);
    process.off("SIGHUP", stop);
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
  return status;
}

async function runServer(
  server: ReturnType<typeof createServer>,
  dispatcher: Awaited<ReturnType<typeof workerProcess>>,
  lanePool: LanePool,
  clients: Map<number, () => void>,
  stop: () => void,
  signal: AbortSignal,
  args: ListenArgs,
) {
  const { path, idle, runtime, port } = args;
  let pending = 0;
  let accepted = 0;
  const timer = setTimeout(() => {
    if (pending === 0) stop();
  }, idle * 1000);
  async function dispatch(line: string, batch: unknown, reqSignal?: AbortSignal) {
    // A reconcile stops when its client disconnects or the daemon stops (#1515 review F1).
    const rpcSignal = reqSignal === undefined ? signal : AbortSignal.any([reqSignal, signal]);
    const serviceReply = handleServiceRpc(args.services, batch, rpcSignal);
    if (typeof serviceReply === "string") return serviceReply;
    const reply = serviceReply ?? handleLedgerRpc(args.ledger, batch);
    if (typeof reply === "string") return reply;
    pending++; // An async service reply (daemon.fleet.reconcile) also holds the idle timer.
    try {
      if (reply !== undefined) return await reply;
      if (isolated(batch, dispatcher.child === undefined))
        return await lanePool.dispatch(line, batch, reqSignal);
      return (
        (await dispatcher.dispatch(line, batch)) ??
        (await lanePool.dispatch(line, batch, reqSignal, true))
      );
    } finally {
      if (--pending === 0) timer.refresh();
    }
  }
  function currentEngine() {
    try {
      if (directoryId(engineRoot) === engineId && directoryId(scriptsRoot) === scriptsId)
        return true;
    } catch {
      // A missing checkout is stale too.
    }
    stop();
    return false;
  }
  const respond = responder(path, dispatcher, lanePool, timer, args, dispatch);
  server.on("connection", (socket) => {
    const id = accepted++;
    clients.set(id, () => {
      socket.destroy();
    });
    socket.once("close", () => clients.delete(id));

    void serve(socket, dispatcher.python, currentEngine, respond).catch((error: unknown) => {
      if (error instanceof df.FrameOverflow) {
        socket.end(df.oversizeReply);
      } else socket.destroy();
    });
  });
  try {
    if (dispatcher.child) await spawned(dispatcher.child);
    server.listen(path);
    await df.listening(server);
    chmodSync(path, 0o600);
    const closed = closing(server);
    if (port !== undefined) {
      const { startHttp } = await import("./daemon-http.ts");
      if (!signal.aborted)
        await startHttp(port, path, runtime, signal, currentEngine, respond, args.events);
    }
    console.log("listening", path);
    if (signal.aborted) stop();
    await closed;
  } finally {
    stop();
    clearTimeout(timer);
  }
}
