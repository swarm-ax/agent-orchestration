import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import process from "node:process";

import { bridgeArgs, hasBridge } from "./bridge-script.ts";
import { record } from "./contracts.ts";
import { scriptsRoot } from "./daemon-checkout.ts";
import {
  batchError,
  extractRawId,
  frames,
  invalidRequestReply,
  isInvalidRequestHeader,
} from "./daemon-frames.ts";
import { PYTHON_UNAVAILABLE } from "./daemon-path.ts";
import { signalGroup } from "./lifecycle-supervisor.ts";
import { selfEntry } from "./self-entry.ts";

const maxWorkersLimit = 16;
const minTimeoutMs = 1_000;
const maxTimeoutMs = 300_000;
const defaultMaxQueue = 16;
const killGraceMs = 250;
const DEFERRED_REPLY = '{"status":"defer"}';
const workerCli = selfEntry();

function requestSig(key: string, req: unknown): string | undefined {
  if (!record(req) || typeof req.method !== "string" || !record(req.params)) return undefined;
  if (typeof req.params.command !== "string") return undefined;
  const flags: string[] = [];
  if (Array.isArray(req.params.argv))
    for (const a of req.params.argv)
      if (typeof a === "string" && a.startsWith("-")) flags.push(a.split("=")[0] ?? "");
  return `${key}|${req.method}:${req.params.command}:${flags.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join(",")}`;
}

function rpcErrorReply(request: unknown, line: string, code: number, message: string): string {
  if (Array.isArray(request)) return batchError(line.slice(line.indexOf("\t") + 1), code, message);
  if (!record(request) || isInvalidRequestHeader(request)) return invalidRequestReply;
  if (!("id" in request)) return "";
  const tab = line.indexOf("\t");
  const rawId = extractRawId(tab < 0 ? line : line.slice(tab + 1));
  if (rawId !== undefined)
    return `{"jsonrpc":"2.0","id":${rawId},"error":{"code":${code},"message":${JSON.stringify(message)}}}`;
  return JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code, message } });
}
export { rpcErrorReply };

type LaneWorker = {
  send: (frame: string) => Promise<string>;
  kill: (signal: NodeJS.Signals) => void;
  exited: Promise<void>;
  dead: boolean;
  busy: boolean;
  retiring?: boolean;
  kind?: "python" | "ts";
  contextKey?: string;
  durable?: boolean;
};

function signalChild(child: ChildProcess, signal: NodeJS.Signals, group = false): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  if (group && signalGroup(child.pid, signal)) return;
  try {
    child.kill(signal);
  } catch {
    /* Already exited. */
  }
}

function spawnLaneWorker(durable: boolean, kind: "python" | "ts", python = "python3"): LaneWorker {
  const ts = kind === "ts";
  const child = spawn(
    ts ? process.execPath : python,
    ts
      ? [workerCli, "--rpc-worker", durable ? "--durable" : "--no-durable"]
      : [...bridgeArgs(), "--serve", ...(durable ? ["--durable"] : [])],
    {
      stdio: ["pipe", "pipe", "inherit"],
      detached: process.platform !== "win32",
    },
  );
  const lines = frames(child.stdout);
  let settled = false;
  let onExit: (() => void) | undefined;
  let resolveExit!: () => void;
  const exited = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  const worker: LaneWorker = {
    dead: false,
    busy: false,
    exited,
    async send(frame: string) {
      if (worker.dead) throw new Error("Lane 2 worker stopped");
      let rejectExit!: (error: Error) => void;
      const exitGuard = new Promise<never>((_, reject) => {
        rejectExit = reject;
      });
      onExit = () => rejectExit(new Error("Lane 2 worker stopped"));
      try {
        child.stdin.write(frame + "\n");
        const nextLine = lines.next();
        nextLine.then(
          () => undefined,
          () => undefined,
        );
        const reply = await Promise.race([nextLine, exitGuard]);
        if (reply.done === true) throw new Error("Lane 2 worker stopped");
        return reply.value;
      } finally {
        onExit = undefined;
      }
    },
    kill(signal: NodeJS.Signals) {
      worker.dead = true;
      signalChild(child, signal, ts);
    },
  };
  const markExited = () => {
    if (settled) return;
    settled = true;
    worker.dead = true;
    const notify = onExit;
    onExit = undefined;
    notify?.();
    if (ts && child.pid !== undefined) signalGroup(child.pid, "SIGKILL");
    resolveExit();
  };
  child.stdin.on("error", () => worker.kill("SIGKILL"));
  child.once("error", markExited);
  child.once("exit", markExited);
  return worker;
}

type PendingJob = {
  line: string;
  request: unknown;
  signal: AbortSignal | undefined;
  timer: NodeJS.Timeout;
  settled: boolean;
  python: boolean;
  key: string;
  opt: PoolOpts | undefined;
  worker: LaneWorker | undefined;
  onAbort: () => void;
  finish: (reply: string) => void;
};

type PoolOpts = {
  python?: boolean;
  key?: string;
  guard?: () => string | undefined;
  /** The barrier for this call, when it differs from the pool's. */
  durable?: boolean;
  /** Refuse with this message instead of using Python. */
  noPython?: string | undefined;
};

type LanePoolOptions = {
  maxWorkers: number;
  timeoutMs: number;
  durable: boolean;
  backend?: "python" | "ts";
  maxQueue?: number;
  python?: string | undefined;
  canUsePython?: () => boolean;
  onSpawnPython?: () => void;
  spawnWorker?: (durable: boolean, kind: "python" | "ts", key: string) => LaneWorker;
};

export class LanePool {
  readonly maxWorkers: number;
  readonly timeoutMs: number;
  readonly maxQueue: number;
  private readonly durable: boolean;
  private readonly opts: LanePoolOptions;
  private readonly workers = new Set<LaneWorker>();
  private readonly deferred = new Set<string>();
  private readonly exiting = new Map<LaneWorker, Promise<void>>();
  private readonly active = new Set<PendingJob>();
  private readonly queue: PendingJob[] = [];
  private closing = false;
  private closePromise: Promise<void> | undefined;

  constructor(options: LanePoolOptions) {
    if (
      !Number.isInteger(options.maxWorkers) ||
      options.maxWorkers < 1 ||
      options.maxWorkers > maxWorkersLimit
    )
      throw new Error(
        `Invalid Lane 2 worker cap; action: set AO_LANE2_MAX_WORKERS to an integer from 1 to ${maxWorkersLimit}`,
      );
    if (
      !Number.isInteger(options.timeoutMs) ||
      options.timeoutMs < minTimeoutMs ||
      options.timeoutMs > maxTimeoutMs
    )
      throw new Error(
        `Invalid Lane 2 timeout; action: set AO_LANE2_TIMEOUT_MS to an integer from ${minTimeoutMs} to ${maxTimeoutMs}`,
      );
    const maxQueue = options.maxQueue ?? defaultMaxQueue;
    if (!Number.isInteger(maxQueue) || maxQueue < 1)
      throw new Error("Invalid Lane 2 queue cap; expected a positive integer");
    this.maxWorkers = options.maxWorkers;
    this.timeoutMs = options.timeoutMs;
    this.maxQueue = maxQueue;
    this.durable = options.durable;
    this.opts = options;
  }

  get workerCount(): number {
    return this.workers.size;
  }

  get queuedCount(): number {
    return this.queue.length;
  }

  private acquire(
    kind: "python" | "ts",
    key: string,
    durable = this.durable,
  ): LaneWorker | null | undefined {
    let mismatchedIdle: LaneWorker | undefined;
    for (const worker of this.workers) {
      if (worker.dead || worker.retiring === true || worker.busy) continue;
      if (worker.kind === kind && worker.contextKey === key && worker.durable === durable) {
        worker.busy = true;
        return worker;
      }
      mismatchedIdle ??= worker;
    }
    if (this.workers.size >= this.maxWorkers) {
      if (mismatchedIdle !== undefined) this.retire(mismatchedIdle, "SIGTERM");
      return undefined;
    }
    let created: LaneWorker;
    try {
      if (kind === "python") this.opts.onSpawnPython?.();
      created =
        this.opts.spawnWorker?.(durable, kind, key) ??
        spawnLaneWorker(durable, kind, this.opts.python);
    } catch {
      return null;
    }
    created.kind = kind;
    created.contextKey = key;
    created.durable = durable;
    created.busy = true;
    this.workers.add(created);
    void created.exited.finally(() => {
      created.dead = true;
      if (this.workers.delete(created)) this.drain();
    });
    return created;
  }

  private retire(worker: LaneWorker, signal: NodeJS.Signals): void {
    if (worker.retiring === true) return;
    worker.retiring = true;
    worker.dead = true;
    worker.busy = true;
    worker.kill(signal);
    const grace = setTimeout(() => worker.kill("SIGKILL"), killGraceMs);
    grace.unref();
    const wait = worker.exited.finally(() => {
      clearTimeout(grace);
      this.exiting.delete(worker);
      if (this.workers.delete(worker)) this.drain();
    });
    this.exiting.set(worker, wait);
  }

  private failJob(job: PendingJob, code: number, message: string, retireSignal?: NodeJS.Signals) {
    if (job.settled) return;
    job.settled = true;
    clearTimeout(job.timer);
    job.signal?.removeEventListener("abort", job.onAbort);
    this.active.delete(job);
    const index = this.queue.indexOf(job);
    if (index >= 0) this.queue.splice(index, 1);
    if (job.worker !== undefined && retireSignal !== undefined) {
      this.retire(job.worker, retireSignal);
      job.worker = undefined;
    }
    job.finish(rpcErrorReply(job.request, job.line, code, message));
  }

  private shouldReusePython(key: string, req: unknown): boolean {
    const k = requestSig(key, req);
    if (k === undefined || !this.deferred.has(k)) return false;
    this.deferred.delete(k);
    this.deferred.add(k);
    return [...this.workers].some(
      (w) =>
        !w.dead && w.retiring !== true && !w.busy && w.kind === "python" && w.contextKey === key,
    );
  }

  private blockPython(line: string, req: unknown, check: boolean, opt?: PoolOpts) {
    if (opt?.noPython !== undefined) return rpcErrorReply(req, line, -32000, opt.noPython);
    const files = () => hasBridge() && existsSync(scriptsRoot + "/orch.py");
    if (this.opts.canUsePython?.() === false || (check && !files()))
      return rpcErrorReply(req, line, -32000, PYTHON_UNAVAILABLE);
    return opt?.guard?.();
  }

  private start(job: PendingJob, worker: LaneWorker): void {
    job.worker = worker;
    this.active.add(job);
    const frame = worker.durable === true && worker.kind !== "ts" ? "1\t" + job.line : job.line;
    worker.send(frame).then(
      (reply) => {
        this.active.delete(job);
        if (worker.dead) this.retire(worker, "SIGKILL");
        else worker.busy = false;
        let out = reply;
        if (!job.settled && worker.kind === "ts" && reply === DEFERRED_REPLY) {
          job.worker = undefined;
          const k = requestSig(job.key, job.request);
          if (k !== undefined) {
            this.deferred.delete(k);
            if (this.deferred.size >= 64)
              this.deferred.delete(this.deferred.values().next().value ?? "");
            this.deferred.add(k);
          }
          const blocked = this.blockPython(job.line, job.request, true, job.opt);
          if (blocked !== undefined) out = blocked;
          else {
            job.python = true;
            this.queue.unshift(job);
            this.drain();
            return;
          }
        }
        if (!job.settled) {
          job.settled = true;
          clearTimeout(job.timer);
          job.signal?.removeEventListener("abort", job.onAbort);
          job.finish(out);
        }
        this.drain();
      },
      () => {
        this.active.delete(job);
        this.retire(worker, "SIGKILL");
        if (!job.settled) this.failJob(job, -32000, "Lane 2 worker exited");
      },
    );
  }

  private drain(): void {
    if (this.closing) return;
    while (this.queue.length > 0) {
      const head = this.queue[0];
      if (head === undefined) return;
      const worker = this.acquire(head.python ? "python" : "ts", head.key, head.opt?.durable);
      if (worker === null) {
        this.failJob(head, -32000, "Lane 2 worker exited");
        continue;
      }
      if (worker === undefined) return;
      const job = this.queue.shift();
      if (job === undefined) {
        worker.busy = false;
        return;
      }
      if (job.settled) {
        worker.busy = false;
        continue;
      }
      this.start(job, worker);
    }
  }

  dispatch(line: string, request: unknown, signal?: AbortSignal, opt?: PoolOpts): Promise<string> {
    if (record(request) && isInvalidRequestHeader(request))
      return Promise.resolve(invalidRequestReply);
    if (this.closing)
      return Promise.resolve(rpcErrorReply(request, line, -32000, "Server shutting down"));
    if (signal?.aborted === true)
      return Promise.resolve(rpcErrorReply(request, line, -32000, "Request cancelled"));
    const tsBackend = this.opts.backend === "ts";
    const key = opt?.key ?? "default";
    const python =
      opt?.python === true ||
      !tsBackend ||
      (opt?.noPython === undefined && this.shouldReusePython(key, request));
    const blocked = python ? this.blockPython(line, request, tsBackend, opt) : undefined;
    if (blocked !== undefined) return Promise.resolve(blocked);
    const immediate = this.acquire(python ? "python" : "ts", key, opt?.durable);
    if (immediate === null)
      return Promise.resolve(rpcErrorReply(request, line, -32000, "Lane 2 worker exited"));
    if (immediate === undefined && this.queue.length >= this.maxQueue)
      return Promise.resolve(rpcErrorReply(request, line, -32000, "Server busy"));
    return new Promise<string>((resolve) => {
      const job: PendingJob = {
        line,
        request,
        signal,
        settled: false,
        python,
        key,
        opt,
        worker: undefined,
        onAbort: () => this.failJob(job, -32000, "Request cancelled", "SIGTERM"),
        timer: setTimeout(
          () => this.failJob(job, -32000, "Lane 2 request timed out", "SIGTERM"),
          this.timeoutMs,
        ),
        finish: resolve,
      };
      signal?.addEventListener("abort", job.onAbort, { once: true });
      if (immediate !== undefined) this.start(job, immediate);
      else this.queue.push(job);
    });
  }

  close(): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise;
    this.closing = true;
    while (this.queue.length > 0) {
      const job = this.queue[0];
      if (job !== undefined) this.failJob(job, -32000, "Server shutting down");
    }
    for (const job of this.active) this.failJob(job, -32000, "Server shutting down", "SIGTERM");
    for (const worker of this.workers) this.retire(worker, "SIGTERM");
    this.closePromise = Promise.all(this.exiting.values()).then(() => undefined);
    return this.closePromise;
  }
}
