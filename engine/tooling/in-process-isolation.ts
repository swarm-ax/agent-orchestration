import { AsyncLocalStorage } from "node:async_hooks";
import { isAbsolute } from "node:path";
import process from "node:process";

export interface Sink {
  stdout: string;
  stderr: string;
}

export interface Place {
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}

export interface Resets {
  readonly resetLedgerSnapshot: () => void;
  readonly resetStdinHandover: () => void;
  readonly resetWrite: () => void;
}

export class Unenterable extends Error {}

const capture = new AsyncLocalStorage<Sink>();
let turn: Promise<unknown> = Promise.resolve();
let host: { env: NodeJS.ProcessEnv; cwd: string } | undefined;

export const hostEnv = (): NodeJS.ProcessEnv => host?.env ?? process.env;
export const hostCwd = (): string => host?.cwd ?? process.cwd();

export function pinned<T extends Place>(call: T): T {
  const env = call.env === undefined || call.env === process.env ? undefined : { ...call.env };
  return { ...call, env };
}

export function spawnPlace(call: Place): {
  cwd: string | undefined;
  env: NodeJS.ProcessEnv | undefined;
} {
  if (host === undefined) return { cwd: call.cwd, env: call.env };
  const cwd = call.cwd ?? host.cwd;
  return { cwd: isAbsolute(cwd) ? cwd : `${host.cwd}/${cwd}`, env: call.env ?? host.env };
}

function replaceEnv(next: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(process.env)) if (next[key] === undefined) delete process.env[key];
  for (const [key, value] of Object.entries(next))
    if (value !== undefined && process.env[key] !== value) process.env[key] = value;
}

function enter(cwd: string): void {
  try {
    process.chdir(cwd);
  } catch (error) {
    throw new Unenterable(cwd, { cause: error });
  }
}

function captured(stream: NodeJS.WriteStream, name: keyof Sink): () => void {
  const own = Object.getOwnPropertyDescriptor(stream, "write");
  const real = stream.write.bind(stream);
  stream.write = (chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
    const sink = capture.getStore();
    if (sink === undefined) return Reflect.apply(real, stream, [chunk, ...rest]) as boolean;
    sink[name] += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    const done = rest.at(-1);
    if (typeof done === "function") (done as () => void)();
    return true;
  };
  return () => {
    if (own === undefined) Reflect.deleteProperty(stream, "write");
    else Object.defineProperty(stream, "write", own);
  };
}

export async function isolated<T>(
  call: Place,
  resets: Resets,
  sink: Sink,
  work: () => Promise<T>,
): Promise<T> {
  const previous = turn;
  const free = Promise.withResolvers<void>();
  turn = free.promise;
  await previous;
  const saved = { env: { ...process.env }, cwd: process.cwd(), exit: process.exitCode };
  host = saved;
  const restores = [captured(process.stdout, "stdout"), captured(process.stderr, "stderr")];
  try {
    replaceEnv(call.env ?? saved.env);
    if (call.cwd !== undefined) enter(call.cwd);
    process.exitCode = undefined;
    return await capture.run(sink, work);
  } finally {
    resets.resetLedgerSnapshot();
    resets.resetStdinHandover();
    resets.resetWrite();
    for (const restore of restores) restore();
    process.exitCode = saved.exit;
    process.chdir(saved.cwd);
    replaceEnv(saved.env);
    host = undefined;
    free.resolve();
  }
}
