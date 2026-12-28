import { AsyncLocalStorage } from "node:async_hooks";
import process from "node:process";

import { resetLedgerSnapshot } from "../src/commands/ledger/reader.ts";
import { resetWrite } from "../src/slice-router/wrote.ts";
import { resetStdinHandover } from "../src/stdin-handover.ts";
import type { CliCall } from "./in-process-eligibility.ts";

export interface Sink {
  stdout: string;
  stderr: string;
}

const capture = new AsyncLocalStorage<Sink>();
let turn: Promise<unknown> = Promise.resolve();

function replaceEnv(next: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(process.env)) if (next[key] === undefined) delete process.env[key];
  for (const [key, value] of Object.entries(next))
    if (value !== undefined && process.env[key] !== value) process.env[key] = value;
}

function captured(
  stream: NodeJS.WriteStream,
  name: keyof Sink,
): { write: NodeJS.WriteStream["write"]; restore: () => void } {
  const own = Object.getOwnPropertyDescriptor(stream, "write");
  const real = stream.write.bind(stream);
  const write = ((chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
    const sink = capture.getStore();
    if (sink === undefined) return Reflect.apply(real, stream, [chunk, ...rest]) as boolean;
    sink[name] += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    const done = rest.at(-1);
    if (typeof done === "function") (done as () => void)();
    return true;
  }) as NodeJS.WriteStream["write"];
  stream.write = write;
  const restore = (): void => {
    if (own === undefined) Reflect.deleteProperty(stream, "write");
    else Object.defineProperty(stream, "write", own);
  };
  return { write, restore };
}

export async function isolated<T>(call: CliCall, work: (sink: Sink) => Promise<T>): Promise<T> {
  const env = { ...(call.env ?? process.env) };
  const previous = turn;
  const free = Promise.withResolvers<void>();
  turn = free.promise;
  await previous;
  const saved = { env: { ...process.env }, cwd: process.cwd(), exit: process.exitCode };
  const streams = [captured(process.stdout, "stdout"), captured(process.stderr, "stderr")];
  try {
    replaceEnv(env);
    if (call.cwd !== undefined) process.chdir(call.cwd);
    process.exitCode = undefined;
    const sink: Sink = { stdout: "", stderr: "" };
    return await capture.run(sink, () => work(sink));
  } finally {
    resetLedgerSnapshot();
    resetStdinHandover();
    resetWrite();
    for (const stream of streams) stream.restore();
    process.exitCode = saved.exit;
    process.chdir(saved.cwd);
    replaceEnv(saved.env);
    free.resolve();
  }
}
