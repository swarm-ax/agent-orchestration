import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { createConnection, type Socket } from "node:net";
import process from "node:process";
import type { TestContext } from "node:test";

import { client, isolate } from "./daemon-fixture.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "./process-timeout.fixture.ts";

export type Reply = {
  id?: unknown;
  result?: { status: number; stdout: string; pid?: number; ts_backend?: boolean };
  error?: { code: number; message: string };
};
/** The whole refusal of a call that only Python could answer. */
export const needsPython =
  "This call requires Python; action: use a TypeScript-supported command, or unset AO_ALLOW_PYTHON for the caller and the daemon";

type Call = {
  jsonrpc: string;
  id: number;
  method: string;
  params: { command: string; argv: string[] };
};
export const call = (command: string, argv: string[], method = "mutate"): Call => ({
  jsonrpc: "2.0",
  id: 7,
  method,
  params: { command, argv },
});
export const friction = "--event friction --ref demo --note note --repo orchard".split(" ");
export const log = (key: string): Call => call("log", [...friction, "--idempotency-key=" + key]);

/** Connects like the client, after it has read its settings, and may edit its greeting. */
export function connecting(
  before: () => void,
  edit?: (greeting: Record<string, unknown>) => void,
): (path: string) => Socket {
  return (path) => {
    before();
    const socket = createConnection(path);
    if (edit === undefined) return socket;
    const write = socket.write.bind(socket);
    socket.write = (chunk: string) => {
      const [first = "", ...rest] = chunk.split("\n");
      const frame = JSON.parse(first) as Record<string, unknown>;
      if (frame.method === "daemon.hello") edit(frame);
      return write([JSON.stringify(frame), ...rest].join("\n"));
    };
    return socket;
  };
}

/** `isolate` by its real path: after `chdir` a relative assets path resolves to that one. */
export function resolved(t: TestContext): ReturnType<typeof isolate> {
  const box = isolate(t);
  const dir = realpathSync(box.dir);
  process.env.AGENT_ORCHESTRATION_ASSETS = dir + "/assets.yaml";
  return { ...box, dir };
}

type Box = {
  dir: string;
  settings: (mode: string, extra?: string) => void;
  ask: (request: unknown, connect?: (path: string) => Socket) => Promise<Reply>;
  boot: () => Promise<ReturnType<ReturnType<typeof isolate>["start"]>>;
  rows: () => number;
  remote: Awaited<ReturnType<typeof client>>["remote"];
};
export async function setup(t: TestContext, durability: string): Promise<Box> {
  const { dir, start } = resolved(t);
  cpSync("contracts", dir + "/engine/contracts", { recursive: true });
  const settings = (mode: string, extra = "") =>
    writeFileSync(
      dir + "/assets.yaml",
      `preferences:\n  daemon:\n    mode: on\n    durability: ${mode}\n${extra}`,
    );
  settings(durability);
  const { remote } = await client(dir);
  const ask = async (request: unknown, connect?: (path: string) => Socket) =>
    JSON.parse((await remote(JSON.stringify(request), connect, 30_000)) ?? "null") as Reply;
  const boot = async () => {
    const child = start();
    await once(child.stdout, "data", { signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS) });
    return child;
  };
  const rows = () =>
    existsSync(dir + "/ledger.jsonl")
      ? readFileSync(dir + "/ledger.jsonl", "utf8")
          .trim()
          .split("\n").length
      : 0;
  return { dir, settings, ask, boot, rows, remote };
}

/** The first `python3` on PATH only leaves a mark. */
export function trapPython(dir: string): void {
  mkdirSync(dir + "/bin");
  writeFileSync(dir + "/bin/python3", `#!/bin/sh\ntouch '${dir}/python-ran'\nexit 97\n`);
  chmodSync(dir + "/bin/python3", 0o755);
  process.env.PATH = `${dir}/bin:${process.env.PATH ?? ""}`;
}

export function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const path = entry.parentPath + "/" + entry.name;
    if (path.startsWith(dir + "/ao/")) continue;
    if (!entry.isFile()) out[path] = "";
    else {
      try {
        out[path] = readFileSync(path, "base64");
      } catch {
        out[path] = "<unreadable>";
      }
    }
  }
  return out;
}

const syncTraceHook = `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const dir = fs.realpathSync(process.env.AO_TEST_DIR), { openSync, closeSync, fsyncSync, writeSync } = fs;
const fds = new Map(), logFd = openSync(dir + "/synced", "a");
fs.openSync = (p, ...r) => { const fd = openSync(p, ...r); fds.set(fd, String(p)); return fd; };
fs.closeSync = (fd) => { fds.delete(fd); return closeSync(fd); };
fs.fsyncSync = (fd) => {
  const p = fds.get(fd);
  if (p?.startsWith(dir + "/.idempotency/") && p.endsWith(".json")) {
    const b = p.slice((dir + "/.idempotency/").length);
    if (fs.existsSync(dir + "/fail-" + b)) throw Object.assign(new Error("EIO"), { code: "EIO" });
    const res = fsyncSync(fd); writeSync(logFd, "receipt:" + b + "\\n"); return res;
  }
  const res = fsyncSync(fd);
  if (p === dir + "/ledger.jsonl") writeSync(logFd, "ledger\\n");
  else if (p === dir + "/.idempotency") writeSync(logFd, "dir\\n");
  return res;
};
syncBuiltinESMExports();`;

export const traceSync = (dir: string): void => {
  process.env.AO_TEST_DIR = dir;
  process.env.NODE_OPTIONS = "--import=data:text/javascript," + encodeURIComponent(syncTraceHook);
};
export const hashKey = (key: string): string => createHash("sha256").update(key).digest("hex");
