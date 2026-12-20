import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";

import { record } from "./contracts.ts";
import { extractRawId, frames } from "./daemon-frames.ts";
import { interpreter } from "./daemon-path.ts";
import { bridge } from "./dispatcher.ts";

const maxWorkersLimit = 16;
const minTimeoutMs = 1_000;
const maxTimeoutMs = 300_000;
const defaultMaxQueue = 16;
const killGraceMs = 250;

function rpcErrorReply(request: unknown, line: string, code: number, message: string): string {
  if (!record(request))
    return JSON.stringify({ jsonrpc: "2.0", id: null, error: { code, message } });
  if (!("id" in request)) return "";
  const tab = line.indexOf("\t");
  const rawId = extractRawId(tab < 0 ? line : line.slice(tab + 1));
  if (rawId !== undefined)
    return `{"jsonrpc":"2.0","id":${rawId},"error":{"code":${code},"message":${JSON.stringify(message)}}}`;
  return JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code, message } });
}

type LaneWorker = {
  send: (frame: string) => Promise<string>;
  kill: (signal: NodeJS.Signals) => void;
  exited: Promise<void>;
  dead: boolean;
  busy: boolean;
};

function signalChild(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill(signal);
  } catch {
    /* Already exited. */
  }
}

function spawnLaneWorker(durable: boolean): LaneWorker {
  const python = interpreter();
  const child = spawn(
    python?.path ?? "python3",
    ["-I", bridge, "--serve", ...(durable ? ["--durable"] : [])],
    {
      stdio: ["pipe", "pipe", "inherit"],
    },
  );
  const lines = frames(child.stdout);
  const worker: LaneWorker = {
    dead: false,
    busy: false,
    exited: once(child, "exit").then(() => {
      worker.dead = true;
    }),
    async send(frame: string) {
      if (worker.dead) throw new Error("Lane 2 worker stopped");
      child.stdin.write(frame + "\n");
      const reply = await lines.next();
      if (reply.done === true) throw new Error("Lane 2 worker stopped");
      return reply.value;
    },
    kill(signal: NodeJS.Signals) {
      worker.dead = true;
      signalChild(child, signal);
    },
  };
  child.stdin.on("error", () => worker.kill("SIGKILL"));
  child.once("error", () => {
    worker.dead = true;
  });
  return worker;
}

type PendingJob = {
  line: string;
  request: unknown;
  signal: AbortSignal | undefined;
  timer: NodeJS.Timeout;
  settled: boolean;
  worker: LaneWorker | undefined;
  onAbort: () => void;
  finish: (reply: string) => void;
};

type LanePoolOptions = {
  maxWorkers: number;
  timeoutMs: number;
  durable: boolean;
  maxQueue?: number;
  spawnWorker?: (durable: boolean) => LaneWorker;
};

export class LanePool {
  readonly maxWorkers: number;
  readonly timeoutMs: number;
  readonly maxQueue: number;
  private readonly durable: boolean;
  private readonly spawnWorker: (durable: boolean) => LaneWorker;
  private readonly workers = new Set<LaneWorker>();
  private readonly exiting = new Set<Promise<void>>();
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

  private acquire(): LaneWorker | undefined {
    for (const worker of this.workers) {
      if (worker.dead) {
        this.workers.delete(worker);
        continue;
      }
      if (!worker.busy) {
        worker.busy = true;
        return worker;
      }
    }
    if (this.workers.size >= this.maxWorkers) return undefined;
    const created = this.spawnWorker(this.durable);
    created.busy = true;
    this.workers.add(created);
    return created;
  }

  private retire(worker: LaneWorker, signal: NodeJS.Signals): void {
    this.workers.delete(worker);
    worker.kill(signal);
    const grace = setTimeout(() => worker.kill("SIGKILL"), killGraceMs);
    grace.unref();
    const wait = worker.exited.finally(() => {
      clearTimeout(grace);
      this.exiting.delete(wait);
    });
    this.exiting.add(wait);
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
      this.drain();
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
        if (worker.dead) this.workers.delete(worker);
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
        this.workers.delete(worker);
        worker.kill("SIGKILL");
        if (!job.settled) this.failJob(job, -32000, "Lane 2 worker exited");
        this.drain();
      },
    );
  }

  private drain(): void {
    if (this.closing) return;
    while (this.queue.length > 0) {
      const worker = this.acquire();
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

  dispatch(line: string, request: unknown, signal?: AbortSignal): Promise<string> {
    if (this.closing)
      return Promise.resolve(rpcErrorReply(request, line, -32000, "Server shutting down"));
    if (signal?.aborted === true)
      return Promise.resolve(rpcErrorReply(request, line, -32000, "Request cancelled"));
    const immediate = this.acquire();
    if (immediate === undefined && this.queue.length >= this.maxQueue)
      return Promise.resolve(rpcErrorReply(request, line, -32000, "Server busy"));
    return new Promise<string>((resolve) => {
      const job: PendingJob = {
        line,
        request,
        signal,
        settled: false,
        worker: undefined,
        onAbort: () => this.failJob(job, -32000, "Request cancelled", "SIGTERM"),
        timer: setTimeout(
          () => this.failJob(job, -32000, "Lane 2 request timed out", "SIGKILL"),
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
    this.closePromise = Promise.all(this.exiting).then(() => undefined);
    return this.closePromise;
  }
}
