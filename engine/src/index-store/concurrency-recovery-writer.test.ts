import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";

import { runStatusCommand } from "../commands/assets/status.ts";
import { appendLocked, ROTATE_BYTES } from "../commands/ledger/store.ts";
import { runUsage } from "../commands/ops/usage.ts";
import { runPlansItem } from "../commands/plans/item.ts";
import { ledgerEntries } from "../commands/review/ledger-read.ts";
import { context, paths, TIMEOUT, type Resource } from "./concurrency-recovery-fixture.fixture.ts";
import { busy } from "./locks.ts";

const NOW = "2026-11-20T21:00:00Z";
const fsWrite = fs.writeSync;
const send = (value: unknown): void => {
  fsWrite(1, JSON.stringify(value) + "\n");
};

export function row(ref: string): Record<string, string> {
  return {
    event: "select",
    repo: "demo-app",
    ref,
    complexity: "standard",
    risk: "low",
    provider: "p",
    model: "model-a",
    effort: "low",
    role: "implementer",
    ts: NOW,
  };
}

export function appendDedup(path: string, ref: string, beforeWrite?: () => void): boolean {
  const payload = row(ref);
  return appendLocked(
    path,
    false,
    () => {
      const seen = ledgerEntries(path, { strict: true }).some(
        ([, entry]) =>
          entry.get("event") === payload.event &&
          entry.get("repo") === payload.repo &&
          entry.get("ref") === payload.ref,
      );
      if (seen) return undefined;
      return () => {
        beforeWrite?.();
        return JSON.stringify(payload) + "\n";
      };
    },
    undefined,
    ROTATE_BYTES,
  );
}

function park(): void {
  send("parked");
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  const until = performance.now() + TIMEOUT;
  const byte = Buffer.alloc(1);
  // Closing stdin releases the writer. Libuv's pipe may report EAGAIN while it is open.
  for (;;) {
    try {
      if (fs.readSync(0, byte) === 0) return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
    }
    if (performance.now() >= until) throw new Error("parent did not release the writer");
    Atomics.wait(sleeper, 0, 0, 5);
  }
}

function observeContention(lock: string): void {
  const exec = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, "exec")
    ?.value as DatabaseSync["exec"];
  let reported = false;
  DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string): void {
    try {
      exec.call(this, sql);
    } catch (error) {
      if (!reported && busy(error) && this.location() === lock) {
        reported = true;
        send("blocked");
      }
      throw error;
    }
  };
}

function beforeUsageWrite(ledger: string, pause: () => void): void {
  const target = fs.statSync(ledger);
  fs.writeSync = new Proxy(fsWrite, {
    apply(write, receiver, args: [number, ...unknown[]]) {
      const fd = fs.fstatSync(args[0]);
      if (fd.dev === target.dev && fd.ino === target.ino) {
        fs.writeSync = fsWrite;
        syncBuiltinESMExports();
        pause();
      }
      return Reflect.apply(write, receiver, args) as number;
    },
  });
  syncBuiltinESMExports();
}

function afterPlanStaging(pause: () => void): void {
  const chmod = fs.fchmodSync;
  fs.fchmodSync = (fd, mode) => {
    chmod(fd, mode);
    fs.fchmodSync = chmod;
    syncBuiltinESMExports();
    pause();
  };
  syncBuiltinESMExports();
}

export function writeResource(
  root: string,
  resource: Resource,
  writer: string,
): boolean | ReturnType<typeof runStatusCommand> {
  const target = paths(root);
  const ctx = context(root);
  const pause = writer === "first" ? park : undefined;
  switch (resource) {
    case "ledger":
      return appendDedup(target.ledger, "shared", pause);
    case "usage":
      if (pause !== undefined) beforeUsageWrite(target.usage, pause);
      return runUsage(
        [
          "--from",
          "manual",
          "--run-id",
          "once",
          "--role",
          "implementer",
          "--assets",
          target.assets,
          "--now",
          NOW,
        ],
        ctx,
      );
    case "plan":
      if (pause !== undefined) afterPlanStaging(pause);
      return runPlansItem([target.plan, writer, "--new", "--now", NOW], {
        ...ctx,
        assetsPath: target.planAssets,
      });
    case "assets":
      return runStatusCommand([writer, "low", "--assets", target.assets, "--now", NOW], {
        env: ctx.env,
        ...(pause === undefined ? {} : { hooks: { afterCheck: pause } }),
      });
  }
}

function lockPath(root: string, resource: Resource): string {
  const suffix = { ledger: ".write", usage: ".write", plan: ".items", assets: "" }[resource];
  return paths(root)[resource] + suffix + ".lock.sqlite";
}

if (import.meta.main && process.argv[2] !== undefined) {
  const root = process.cwd();
  const resource = process.argv[2] as Resource;
  const writer = process.argv[3] ?? "";
  if (writer === "second") observeContention(lockPath(root, resource));
  send(writeResource(root, resource, writer));
}
