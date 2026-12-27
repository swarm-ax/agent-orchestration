import { spawn, type ChildProcess } from "node:child_process";
import process from "node:process";

import { record } from "./contracts.ts";
import { rpcErrorReply } from "./daemon-error.ts";
import { frames, invalidRequestReply, isInvalidRequestHeader } from "./daemon-frames.ts";
import { interpreter } from "./daemon-path.ts";
import { bridge } from "./dispatcher.ts";
import { signalGroup } from "./lifecycle-supervisor.ts";
import { deferred, pythonBridge, unavailable, workerArgs } from "./rpc-backend.ts";

const maxWorkersLimit = 16;
const minTimeoutMs = 1_000;
const maxTimeoutMs = 300_000;
const defaultMaxQueue = 16;
const killGraceMs = 250;

type LaneWorker = {
  send: (frame: string) => Promise<string>;
  kill: (signal: NodeJS.Signals) => void;
  exited: Promise<void>;
  dead: boolean;
  busy: boolean;
  retiring?: boolean;
  ts?: boolean;
};

function signalChild(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill(signal);
  } catch {
    /* Already exited. */
  }
}

function spawnLaneWorker(durable: boolean, ts = false): LaneWorker {
  const python = ts ? undefined : interpreter();
  const child = spawn(
    ts ? process.execPath : (python?.path ?? "python3"),
    ts ? workerArgs : ["-I", bridge, "--serve", ...(durable ? ["--durable"] : [])],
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
    ts,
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
      if (
        ts &&
        child.pid !== undefined &&
        child.exitCode === null &&
        child.signalCode === null &&
        signalGroup(child.pid, signal)
      )
        return;
      signalChild(child, signal);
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
  worker: LaneWorker | undefined;
  onAbort: () => void;
  finish: (reply: string) => void;
};

type LanePoolOptions = {
  maxWorkers: number;
  timeoutMs: number;
  durable: boolean;
  maxQueue?: number;
  spawnWorker?: (durable: boolean, ts: boolean) => LaneWorker;
};

export class LanePool {
  readonly maxWorkers: number;
  readonly timeoutMs: number;
  readonly maxQueue: number;
  private readonly durable: boolean;
  private readonly spawnWorker: (durable: boolean, ts: boolean) => LaneWorker;
  private readonly workers = new Set<LaneWorker>();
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
    this.spawnWorker = options.spawnWorker ?? spawnLaneWorker;
  }

  get workerCount(): number {
    return this.workers.size;
  }

  get queuedCount(): number {
    return this.queue.length;
  }

  private acquire(python: boolean): LaneWorker | undefined {
    const ts = !python && !this.durable && process.env.AO_DAEMON_BACKEND === "ts";
    for (const worker of this.workers) {
      if (worker.dead || worker.retiring === true) continue;
      if (!worker.busy) {
        if ((worker.ts === true) !== ts) {
          this.retire(worker, "SIGTERM");
          continue;
        }
        worker.busy = true;
        return worker;
      }
    }
    if (this.workers.size >= this.maxWorkers) return undefined;
    const created = this.spawnWorker(this.durable, ts);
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

  private start(job: PendingJob, worker: LaneWorker): void {
    job.worker = worker;
    this.active.add(job);
    const frame = this.durable ? "1\t" + job.line : job.line;
    worker.send(frame).then(
      (reply) => {
        this.active.delete(job);
        if (!job.settled && worker.ts === true && reply === deferred) {
          job.worker = undefined;
          this.retire(worker, "SIGTERM");
          if (!pythonBridge()) this.failJob(job, -32000, unavailable);
          else {
            job.python = true;
            this.queue.unshift(job);
          }
          return;
        }
        if (worker.dead) this.retire(worker, "SIGKILL");
        else worker.busy = false;
        if (!job.settled) {
          job.settled = true;
          clearTimeout(job.timer);
          job.signal?.removeEventListener("abort", job.onAbort);
          job.finish(reply);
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
      const worker = this.acquire(this.queue[0]?.python === true);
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

  dispatch(line: string, request: unknown, signal?: AbortSignal, python = false): Promise<string> {
    if (record(request) && isInvalidRequestHeader(request))
      return Promise.resolve(invalidRequestReply);
    if (this.closing)
      return Promise.resolve(rpcErrorReply(request, line, -32000, "Server shutting down"));
    if (signal?.aborted === true)
      return Promise.resolve(rpcErrorReply(request, line, -32000, "Request cancelled"));
    if (python && !pythonBridge())
      return Promise.resolve(rpcErrorReply(request, line, -32000, unavailable));
    const immediate = this.acquire(python);
    if (immediate === undefined && this.queue.length >= this.maxQueue)
      return Promise.resolve(rpcErrorReply(request, line, -32000, "Server busy"));
    return new Promise<string>((resolve) => {
      const job: PendingJob = {
        line,
        request,
        signal,
        settled: false,
        python,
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
