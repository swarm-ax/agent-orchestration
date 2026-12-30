import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { tree } from "../../src/slice-router/host-shape/tree.ts";
import { bridge, env, home, key, options, root } from "./rpc-key-fixture.ts";

// Keyed calls with AO_IDEMPOTENCY_BACKEND=sqlite (#618). The engine's Python child exits 97, so a
// call handed to Python is never mistaken for an answer.
const DEFERRED = 97;
const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
const preload = new URL("./rpc-key-preload.ts", import.meta.url).href;
const backend = new URL("./receipt-backend-hook.ts", import.meta.url).href;
export const lock = `${root}.lock.sqlite`;
type Extra = Record<string, string>;
type Done = { status: number | null; stdout: string; stderr: string };
type Started = {
  child: ChildProcessWithoutNullStreams;
  closed: Promise<Done>;
  out: { stdout: string; stderr: string };
};
export const keyed = (args: readonly string[], k = key): string[] => [
  ...args,
  "--idempotency-key",
  k,
];

export function start(python: boolean, args: readonly string[], extra: Extra = {}): Started {
  const stub = join(home, "stub");
  mkdirSync(stub, { recursive: true });
  writeFileSync(join(stub, "python3"), `#!/bin/sh\nexit ${DEFERRED}\n`, { mode: 0o755 });
  const pause = extra.TEST_SQLITE_PHASE === undefined ? [] : ["--import", preload];
  const vars = { ...env, AO_ENGINE: "ts", AO_IDEMPOTENCY_BACKEND: "sqlite", ...extra };
  const child = python
    ? spawn("python3", ["-IB", bridge, "--cli", ...args], { ...options, env: vars })
    : spawn(process.execPath, ["--import", backend, ...pause, cli, ...args], {
        ...options,
        env: { ...vars, PATH: `${stub}:${env.PATH}` },
      });
  const out = { stdout: "", stderr: "" };
  child.stdout.on("data", (chunk: Buffer) => (out.stdout += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (out.stderr += chunk.toString()));
  const closed = once(child, "close").then(([status]) => ({
    status: status as number | null,
    ...out,
  }));
  return { child, closed, out };
}
export const call = (args: readonly string[], extra: Extra = {}): Promise<Done> =>
  start(false, args, extra).closed;
export const python = (args: readonly string[], extra: Extra = {}): Promise<Done> =>
  start(true, args, extra).closed;
export const host = (): Record<string, string> =>
  Object.fromEntries(
    Object.entries(tree(home)).filter(
      ([path]) => !path.startsWith("stub") && !path.includes("/engine-calls"),
    ),
  );

export function query<T>(path: string, work: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path);
  try {
    return work(db);
  } finally {
    db.close();
  }
}
export const bodies = (): string[] =>
  query(root, (db) => db.prepare("SELECT body FROM receipts ORDER BY written_ms").all()).map(
    (row) => String(row["body"]),
  );
export const update = (sql: string, ...values: (string | number)[]): unknown =>
  query(root, (db) => db.prepare(sql).run(...values));
