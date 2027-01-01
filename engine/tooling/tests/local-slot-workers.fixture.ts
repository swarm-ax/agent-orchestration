import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { scratchRoot } from "../scratch-root.ts";

export function sandbox(t: TestContext, slots: number): { dir: string; env: NodeJS.ProcessEnv } {
  const dir = mkdtempSync(join(scratchRoot(), "local-slot-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AO_VERIFY_SLOT_DIR: dir,
    AO_VERIFY_SLOTS: String(slots),
    AO_NATIVE_BUILD_SLOTS: "1",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  for (const name of [
    "CI",
    "AO_VERIFY_SLOT",
    "AO_VERIFY_SLOT_HELD",
    "AO_NATIVE_BUILD_SLOT_HELD",
    "AO_REPLAY_SLOT_HELD",
  ])
    Reflect.deleteProperty(env, name);
  return { dir, env };
}

// Each worker prints "busy" the first time every slot is taken, "held" once it owns one,
// and lets go when its input closes. "orphan" also leaves a child that inherits the slot file.
// A kind as the mode asks for that second slot after the first input line.
export const slotWorkers = (cli: string) =>
  ({
    node: `
    import { spawn } from "node:child_process";
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { existsSync, readdirSync, readFileSync, readlinkSync, readSync, writeSync } from "node:fs";
    import { acquireVerifySlot } from ${JSON.stringify(cli)};
    if (process.env.TEST_QUEUE_FULL === "1") {
      const mkdir = fs.mkdirSync;
      fs.mkdirSync = (path, options) => {
        if (String(path).includes("/.queue-verify")) {
          throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
        }
        return mkdir(path, options);
      };
      syncBuiltinESMExports();
    }
    let said = false;
    let reported = false;
    let keptWaiting = false;
    const host = { readHostFile: (path) => path === "/proc/meminfo"
      ? "MemAvailable: " + process.env.TEST_HOST_MEM_KIB + " kB" : "0.01 0 0",
      now: () => said ? 5000 : 0,
      memory: () => ({ share: process.env.TEST_MEMORY_READY && !existsSync(process.env.TEST_MEMORY_READY) ? 1 : 0, full: 0 }),
      headroom: () => Infinity, sleep: (ms) => {
      if (said && !reported && process.env.TEST_FULL_STDERR === "1") {
        writeSync(1, "noticed\\n");
        reported = true;
      }
      if (process.env.TEST_STEP_GRACE === "1") {
        if (ms >= 350) {
          writeSync(1, "yielded\\n");
          readSync(0, Buffer.alloc(1));
          keptWaiting = true;
        } else if (keptWaiting) {
          writeSync(1, "missed\\n");
          keptWaiting = false;
        }
      }
      if (!said) writeSync(1, "busy\\n");
      said = true;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(Number(process.env.TEST_POLL_MS ?? 20), process.env.TEST_REAL_POLL === "1" || ms >= 350 ? ms : 0));
    } };
    const [, kind, mode] = process.argv;
    const slot = acquireVerifySlot(kind, host);
    if (mode === "orphan") {
      const table = "/proc/self/fd";
      const files = !existsSync(table) ? [] : readdirSync(table).map(Number).filter((fd) => {
        try { return readlinkSync(table + "/" + fd).endsWith(".lock.sqlite"); } catch { return false; }
      });
      const child = spawn("sleep", ["600"], { stdio: ["ignore", "ignore", "ignore", ...files] });
      writeSync(1, "orphan " + child.pid + "\\n");
    }
    writeSync(1, "held\\n");
    if (mode !== "" && mode !== "orphan") {
      readSync(0, Buffer.alloc(1));
      try {
        acquireVerifySlot(mode, host).release();
        writeSync(1, "held " + mode + "\\n");
      } catch (error) {
        writeSync(1, "refused: " + error.message + "\\n");
      }
    }
    readFileSync(0);
    slot.release();
    writeSync(1, "released\\n");`,
    python: `
import os, subprocess, sys, time
from tools import local_slot
from tools.local_slot import verify_slot
local_slot.read_text = lambda path: (
    "MemAvailable: " + os.environ.get("TEST_HOST_MEM_KIB", "") + " kB"
    if path.name == "meminfo" else "0.01 0 0"
)
said = False
def pause(seconds):
    global said
    if not said:
        print("busy", flush=True)
    said = True
    time.sleep(max(float(os.environ.get("TEST_POLL_MS", "20")) / 1000, seconds if os.environ.get("TEST_REAL_POLL") == "1" or seconds >= 0.35 else 0))
kind, mode = sys.argv[1:]
def memory():
    path = os.environ.get("TEST_MEMORY_READY")
    return (1 if path and not os.path.exists(path) else 0, 0)
host = {"sleep": pause, "memory": memory, "headroom": lambda: float("inf")}
with verify_slot(kind, **host):
    if mode == "orphan":
        table = "/proc/self/fd"
        files = [int(fd) for fd in (os.listdir(table) if os.path.exists(table) else ())
                 if os.path.realpath(f"{table}/{fd}").endswith(".lock.sqlite")]
        print("orphan", subprocess.Popen(["sleep", "600"], pass_fds=files).pid, flush=True)
    print("held", flush=True)
    if mode not in ("", "orphan"):
        os.read(0, 1)
        try:
            with verify_slot(mode, **host):
                print("held", mode, flush=True)
        except RuntimeError as error:
            print("refused:", error, flush=True)
    sys.stdin.read()
print("released", flush=True)`,
  }) as const;
