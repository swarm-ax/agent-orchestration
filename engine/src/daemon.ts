import {
  chmodSync,
  existsSync,
  lstatSync,
  readdirSync,
  statSync,
  unlinkSync,
  watch,
} from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { Readable } from "node:stream";

import {
  deadlineMs,
  directoryId,
  socketPath,
  runtimePath,
  scriptsId,
  scriptsPath,
  scriptsRoot,
  engineId,
  engineRoot,
  engineVersion,
} from "./daemon-checkout.ts";
import * as df from "./daemon-frames.ts";
import {
  LanePool,
  classifyLane,
  controlFrame,
  frame,
  matchesCaller,
  parseDaemonLimits,
  rpcErrorReply,
  settings,
  shouldSplitLaneBatch,
  type Frame,
} from "./daemon-lanes.ts";
import { DaemonLedgerSessions, handleLedgerRpc, isLedgerRpc } from "./daemon-ledger-rpc.ts";
import { interpreter, interpreterAt, interpreterId } from "./daemon-path.ts";
import { handleServiceRpc, isServiceRpc } from "./daemon-services-rpc.ts";
import {
  daemonBackend,
  permitsLine,
  resolveChain,
  sourceWatchPaths,
  stamp,
  workerProcess,
} from "./daemon-worker.ts";

type RuntimeServices = import("./daemon-runtime-services.ts").DaemonRuntimeServices;
type EventBus = import("./daemon-events.ts").EventBus;

type Caller = { cwd: string | undefined; py: string | null | undefined; assets: string };
type PythonState = { python?: string | undefined; scriptsId?: string };
type Dispatch = (l: string, b: unknown, sig?: AbortSignal, c?: Caller) => Promise<string>;

type Respond = (
  line: string,
  context: string,
  skew?: boolean,
  request?: Frame,
  signal?: AbortSignal,
  budget?: number,
  caller?: Caller,
) => Promise<string>;
function splitBatch(items: unknown[]) {
  return shouldSplitLaneBatch(items) || items.some(isServiceRpc) || items.some(isLedgerRpc);
}

function responder(
  path: string,
  worker: Awaited<ReturnType<typeof workerProcess>>,
  lanePool: LanePool,
  timer: NodeJS.Timeout,
  { events, services, backend }: Pick<ListenArgs, "events" | "services" | "backend">,
  dispatch: Dispatch,
): Respond {
  const tsBackend = backend === "ts" || undefined;
  const workerPid = () => worker.child?.pid ?? process.pid;
  const resolveCwd = (req: Frame, c?: Caller) => (df.validCwd(req.cwd) ? req.cwd : c?.cwd);
  return async (line, context, skew = false, request = frame(line), signal, budget, caller) => {
    const header = { jsonrpc: "2.0", id: request.id ?? null };
    if (skew)
      return JSON.stringify({ ...header, error: { code: -32001, message: "VERSION_SKEW" } });
    if (Array.isArray(request) && request.length > 0) {
      timer.refresh();
      const reply = await df.dispatchBatch(
        line,
        request,
        context,
        caller?.cwd,
        (itemLine, item) => dispatch(itemLine, item, signal, caller),
        splitBatch(request),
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
        worker_pid: workerPid(),
        ts_backend: tsBackend,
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
    const cwd = resolveCwd(request, caller);
    const reply = await dispatch(df.withCwd(context, cwd) + "\t" + line, request, signal, caller);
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

// Any call to a default daemon (`pins`) may need Python, so hello refuses another interpreter. The
// caller then runs locally, whether or not a Python worker exists yet.
async function serve(
  socket: Socket,
  pythonState: PythonState,
  pins: boolean,
  currentEngine: () => boolean,
  respond: Respond,
) {
  let context: string | undefined;
  let caller: Caller | undefined;
  let acknowledge = false;
  const closed = new AbortController();
  socket.once("close", () => closed.abort());
  for await (const line of df.lines(readable(socket), df.maxRequest)) {
    const request = frame(line);
    if (context === undefined || request.method === "daemon.hello") {
      if (!currentEngine()) return;
      if (
        !matchesCaller(request, pythonState.python, pins || pythonState.scriptsId !== undefined)
      ) {
        socket.end((await respond(line, "null", true, request)) + "\n");
        return;
      }
      context = JSON.stringify(request.context ?? null);
      const py = typeof request.python === "string" ? request.python : null;
      caller = {
        cwd: df.validCwd(request.cwd) ? request.cwd : undefined,
        py: request.context === undefined ? undefined : py,
        assets: typeof request.assets === "string" ? request.assets : "",
      };
    }
    const control = controlFrame(request);
    if (control) acknowledge = request.cwd !== undefined;
    const reply = await respond(line, context, false, request, closed.signal, undefined, caller);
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
      ...daemonBackend(process.env, config.durable),
      pythonState: {},
      port,
      lane2MaxWorkers,
      lane2TimeoutMs,
    });
  } finally {
    lock.close();
  }
}

function touchedSinceStart(
  path: string,
  link: { ctimeMs: number },
  stat: { ctimeMs: number; isDirectory: () => boolean } | undefined,
  hops: readonly { readonly linkPath: string }[],
): boolean {
  const hopChanged = hops.some((hop) => {
    const info = lstatSync(hop.linkPath, { throwIfNoEntry: false });
    return info !== undefined && info.ctimeMs >= performance.timeOrigin;
  });
  if (
    link.ctimeMs < performance.timeOrigin &&
    (stat === undefined || stat.ctimeMs < performance.timeOrigin) &&
    !hopChanged
  )
    return false;
  // mkdir can timestamp the parent later than the child. Still scan every source below.
  const cache =
    path === scriptsRoot && stat?.isDirectory() === true
      ? lstatSync(path + "/__pycache__", { throwIfNoEntry: false })
      : undefined;
  return cache?.isDirectory() !== true || cache.birthtimeMs < performance.timeOrigin;
}

function changedDuringStartup(
  path: string,
  root = true,
  seen = new Set<string>(),
): string | undefined {
  const link = lstatSync(path);
  const chain = root || link.isSymbolicLink() ? resolveChain(path) : undefined;
  const stat = chain === undefined ? link : statSync(chain.resolved, { throwIfNoEntry: false });
  if (stat?.isDirectory() === true) {
    const key = `${stat.dev}:${stat.ino}`;
    if (seen.has(key)) return undefined;
    seen.add(key);
  }
  if (touchedSinceStart(path, link, stat, chain?.hops ?? [])) return path;
  if (stat?.isDirectory() !== true) return undefined;
  for (const name of readdirSync(path)) {
    if (name === "__pycache__") continue;
    const changed = changedDuringStartup(path + "/" + name, false, seen);
    if (changed !== undefined) return changed;
  }
  return undefined;
}

function watchFailure(path: string, error: unknown) {
  if (error instanceof Error && error.message.includes("action:")) return error;
  const reason =
    error instanceof Error && "code" in error && error.code === "ENOSPC"
      ? "Source watch limit reached; action: raise fs.inotify.max_user_watches or set preferences.daemon.mode to off"
      : `${JSON.stringify(String(error))}; action: restart daemon --foreground`;
  return new Error(`${JSON.stringify(path)}: ${reason}`, { cause: error });
}

// A downloaded bundle has no engine sources or bridge.py: its engine root is the installed skill.
function present(paths: string[]): string[] {
  return paths.filter((path) => {
    if (existsSync(path)) return true;
    try {
      statSync(path);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ELOOP";
    }
  });
}

function openWatch(
  opened: ReturnType<typeof watch>[],
  path: string,
  recursive: boolean,
  signal: AbortSignal,
  stop: () => void,
  onEvent: (file: string | null) => void,
) {
  const watcher = watch(path, { recursive }, (_, file) => onEvent(file));
  opened.push(watcher);
  watcher.on("error", (error) => {
    if (signal.aborted) return;
    console.error(watchFailure(path, error).message);
    stop();
  });
}

function watchParentHops(
  opened: ReturnType<typeof watch>[],
  parentEntries: Map<string, Map<string, string[]>>,
  signal: AbortSignal,
  stop: () => void,
  check: (path: string, file: string | null, fullChain: boolean) => void,
) {
  for (const [parent, byName] of parentEntries) {
    try {
      openWatch(opened, parent, false, signal, stop, (file) => {
        if (file !== null) {
          const roots = byName.get(file);
          if (roots !== undefined) for (const rootPath of roots) check(rootPath, file, true);
          return;
        }
        for (const roots of byName.values())
          for (const rootPath of roots) check(rootPath, null, true);
      });
    } catch (error) {
      for (const watcher of opened) watcher.close();
      throw watchFailure(parent, error);
    }
  }
}

function watchSources(signal: AbortSignal, stop: () => void, paths: string[], startup = true) {
  const snapshots = new Map<string, string>();
  const seen = new Set<string>();
  function snapshot(path: string, root: boolean) {
    const link = lstatSync(path, { throwIfNoEntry: false });
    if (link === undefined) return;
    const chain = root || link.isSymbolicLink() ? resolveChain(path) : undefined;
    const entry = stamp(path, root);
    if (entry === undefined) return;
    snapshots.set(path, entry);
    const stat = chain === undefined ? link : statSync(chain.resolved, { throwIfNoEntry: false });
    if (stat?.isDirectory() !== true) return;
    const key = `${stat.dev}:${stat.ino}`;
    if (seen.has(key)) return;
    seen.add(key);
    for (const name of readdirSync(path))
      if (name !== "__pycache__") snapshot(path + "/" + name, false);
  }
  for (const path of paths) snapshot(path, true);
  function changed(path: string) {
    if (signal.aborted) return;
    console.error(`Source changed at ${JSON.stringify(path)}; action: restart daemon --foreground`);
    stop();
  }
  const check = (path: string, file: string | null, fullChain: boolean) => {
    if (file === null || stamp(path, fullChain) !== snapshots.get(path)) changed(path);
  };
  const opened: ReturnType<typeof watch>[] = [];
  const parentEntries = new Map<string, Map<string, string[]>>();
  for (const path of paths) {
    try {
      const chain = resolveChain(path);
      const directory = statSync(chain.resolved).isDirectory();
      openWatch(opened, path, directory, signal, stop, (file) => {
        if (file !== null && file.split("/").includes("__pycache__")) return;
        const isChild = file !== null && directory;
        check(isChild ? path + "/" + file : path, file, !isChild);
      });
      for (const hop of chain.hops) {
        let byName = parentEntries.get(hop.parent);
        if (byName === undefined) {
          byName = new Map();
          parentEntries.set(hop.parent, byName);
        }
        const roots = byName.get(hop.name) ?? [];
        if (!roots.includes(path)) roots.push(path);
        byName.set(hop.name, roots);
      }
    } catch (error) {
      for (const watcher of opened) watcher.close();
      throw watchFailure(path, error);
    }
  }
  watchParentHops(opened, parentEntries, signal, stop, check);
  for (const watcher of opened)
    signal.addEventListener("abort", () => watcher.close(), { once: true });
  if (!startup) return;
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
  backend: "python" | "ts";
  pins: boolean;
  pythonState: PythonState;
  port?: number | undefined;
  lane2MaxWorkers: number;
  lane2TimeoutMs: number;
};
async function listen(args: ListenArgs): Promise<number> {
  const { config, backend, pythonState } = args;
  // Every later launch and every caller check uses this one lookup. Without it, only a daemon
  // that already runs on Python may still leave the name to PATH.
  const recorded = interpreter();
  pythonState.python = interpreterId(recorded);
  const canUsePython = () =>
    recorded === undefined
      ? backend === "python" || config.durable
      : interpreterAt(recorded.path)?.id === recorded.id;
  const options = {
    maxWorkers: args.lane2MaxWorkers,
    timeoutMs: args.lane2TimeoutMs,
    durable: config.durable,
    backend,
    python: recorded?.path,
    canUsePython,
    onSpawnPython: () => {
      if (!canUsePython()) throw new Error("python3 changed");
      if (pythonState.scriptsId !== undefined) return;
      watchSources(sources.signal, stop, present([scriptsRoot, engineRoot + "/bridge.py"]), false);
      pythonState.scriptsId = directoryId(scriptsRoot);
    },
  };
  const lanePool = new LanePool(options);
  // Fast deferrals must never queue behind a slow call, even at cap one.
  const fast = new LanePool({ ...options, maxWorkers: 1 });
  const clients = new Map<number, () => void>();
  const server = createServer();
  const sources = new AbortController();
  const stop = () => {
    args.events.close();
    void lanePool.close();
    void fast.close();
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
    const dispatcher = await workerProcess(stop, config, backend, recorded?.path);
    try {
      const pyBacked = dispatcher.child !== undefined;
      const pyPaths = pyBacked ? [scriptsRoot, engineRoot + "/bridge.py"] : [];
      watchSources(sources.signal, stop, present([...sourceWatchPaths(engineRoot), ...pyPaths]));
      if (pyBacked) pythonState.scriptsId = directoryId(scriptsRoot);
      const python = () => (canUsePython() ? (recorded?.path ?? "python3") : undefined);
      const run = { ...args, python };
      await runServer(server, dispatcher, lanePool, fast, clients, stop, sources.signal, run);
    } finally {
      dispatcher.close();
      await Promise.all([
        lanePool.close(),
        fast.close(),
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
  fast: LanePool,
  clients: Map<number, () => void>,
  stop: () => void,
  signal: AbortSignal,
  args: ListenArgs & { python: () => string | undefined },
) {
  const { path, idle, runtime, port, pythonState, python: launch } = args;
  let pending = 0;
  let accepted = 0;
  const timer = setTimeout(() => {
    if (pending === 0) stop();
  }, idle * 1000);
  async function dispatch(line: string, batch: unknown, reqSignal?: AbortSignal, caller?: Caller) {
    // A reconcile stops when its client disconnects or the daemon stops (#1515 review F1).
    const rpcSignal = reqSignal === undefined ? signal : AbortSignal.any([reqSignal, signal]);
    const serviceReply = handleServiceRpc(args.services, batch, rpcSignal);
    if (typeof serviceReply === "string") return serviceReply;
    const reply = serviceReply ?? handleLedgerRpc(args.ledger, batch);
    if (typeof reply === "string") return reply;
    pending++; // An async service reply (daemon.fleet.reconcile) also holds the idle timer.
    try {
      if (reply !== undefined) return await reply;
      const slow = classifyLane(batch) === "slow-io";
      const python = args.pins && !permitsLine(line, batch);
      if (!slow && !python) {
        const primary = await dispatcher.dispatch(line, batch);
        if (primary !== undefined) return primary;
      }
      return await (slow ? lanePool : fast).dispatch(line, batch, reqSignal, {
        python: !slow || python,
        key: `${slow ? "slow-io" : "fast"}|${caller?.py ?? ""}|${caller?.assets ?? ""}`,
        guard: () =>
          caller?.py !== undefined && caller.py !== pythonState.python
            ? rpcErrorReply(batch, line, -32001, "VERSION_SKEW")
            : undefined,
      });
    } finally {
      if (--pending === 0) timer.refresh();
    }
  }
  let engineCheckedAt = -Infinity;
  let engineDirty = false;
  const engineCheckTtlMs = 250;
  // Not `engineId`: a downloaded bundle names itself by its build stamp, not by a directory.
  const engineDirectory = directoryId(engineRoot);
  function currentEngine(cached = false) {
    if (cached && !engineDirty && performance.now() - engineCheckedAt < engineCheckTtlMs)
      return true;
    try {
      if (directoryId(engineRoot) === engineDirectory && directoryId(scriptsPath) === scriptsId)
        if (
          pythonState.scriptsId === undefined ||
          directoryId(scriptsRoot) === pythonState.scriptsId
        ) {
          engineDirty = false;
          engineCheckedAt = performance.now();
          return true;
        }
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

    void serve(socket, pythonState, args.pins, currentEngine, respond).catch((error: unknown) => {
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
      if (!signal.aborted) {
        const watched = [engineRoot, scriptsPath];
        const watchers: ReturnType<typeof watch>[] = [];
        for (const dir of watched) {
          try {
            const w = watch(dir, { recursive: false }, () => {
              engineDirty = true;
            });
            w.on("error", () => {
              engineDirty = true;
            });
            watchers.push(w);
          } catch {
            engineDirty = true;
          }
        }
        signal.addEventListener(
          "abort",
          () => {
            for (const w of watchers) w.close();
          },
          { once: true },
        );
        await startHttp(port, path, runtime, signal, currentEngine, respond, args.events, launch);
      }
    }
    console.log("listening", path);
    if (signal.aborted) stop();
    await closed;
  } finally {
    stop();
    clearTimeout(timer);
  }
}
