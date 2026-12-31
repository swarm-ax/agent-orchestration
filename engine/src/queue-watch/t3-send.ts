import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import { giveStdin } from "../stdin-handover.ts";

const versionName = pythonRegex("^[A-Za-z0-9][A-Za-z0-9.+-]*\\Z");

type Deadline = Readonly<{ timeoutMs?: number; graceMs?: number }>;

type T3SendAdapter = Readonly<{
  /** Null means the caller cannot establish T3 question safety. */
  database: string | null;
  send(thread: string, text: string): Promise<boolean>;
  sendPrepared(thread: string, text: string): Promise<boolean>;
}>;

function activeBinary(home: string): string | null {
  try {
    const runtime = join(home, "runtime");
    const state = openSync(
      join(runtime, "service-state.json"),
      constants.O_RDONLY | constants.O_NONBLOCK,
    );
    let version: unknown;
    try {
      if (!fstatSync(state).isFile()) return null;
      const data = JSON.parse(readFileSync(state, "utf8")) as { activeVersion?: unknown } | null;
      version = data?.activeVersion;
    } finally {
      closeSync(state);
    }
    if (typeof version !== "string" || !versionName.test(version)) return null;

    const binary = join(runtime, "versions", version, "t3");
    if (!statSync(binary).isFile()) return null;
    accessSync(binary, constants.X_OK);
    return binary;
  } catch {
    return null;
  }
}

function databasePath(home: string): string | null {
  try {
    const path = realpathSync(join(home, "userdata", "statev2.sqlite"));
    return statSync(path).isFile() ? path : null;
  } catch {
    return null;
  }
}

function sendNotice(
  binary: string,
  env: NodeJS.ProcessEnv,
  thread: string,
  text: string,
  { timeoutMs = 30_000, graceMs = 5_000 }: Deadline,
): Promise<string | null> {
  return new Promise((finish) => {
    const child = spawn(binary, ["thread", "send", thread, "-"], {
      env,
      stdio: ["pipe", "ignore", "ignore"],
    });
    let grace: ReturnType<typeof setTimeout> | undefined;
    let stdinFailed = false;
    const timeout = setTimeout(() => {
      grace = setTimeout(() => {
        child.stdin.destroy();
        child.unref();
        finish("T3 send timed out");
      }, graceMs);
      // Leave an unresponsive CLI alone so it can still revoke its own session.
      child.kill("SIGTERM");
    }, timeoutMs);

    function complete(reason: string | null): void {
      clearTimeout(timeout);
      clearTimeout(grace);
      finish(grace === undefined ? reason : "T3 send timed out");
    }

    child.on("error", () => complete("T3 send could not start"));
    child.once("close", (code, signal) => {
      if (signal !== null) complete(`T3 send exited on ${signal}`);
      else if (code !== 0) complete(`T3 send exited with code ${code}`);
      else complete(stdinFailed ? "T3 send could not read the notice" : null);
    });
    child.stdin.on("error", () => {
      stdinFailed = true;
    });
    giveStdin(child, Buffer.from(text));
  });
}

/**
 * The CLI can answer a pending user_input question. The caller must check
 * question safety immediately before calling send.
 */
export function createT3SendAdapter(
  env: NodeJS.ProcessEnv,
  onFailure: (reason: string) => void,
  deadline: Deadline = {},
): T3SendAdapter | null {
  const configured = env["T3CODE_HOME"]?.trim() ?? "";
  const userHome = env["HOME"] ?? homedir();
  let path = configured;
  if (configured === "") path = join(userHome, ".t3");
  else if (configured === "~") path = userHome;
  else if (configured.startsWith("~/") || configured.startsWith("~\\"))
    path = join(userHome, configured.slice(2));
  const home = resolve(path);
  const prepared = activeBinary(home);
  if (prepared === null) return null;
  const childEnv = { ...env, T3CODE_HOME: home };

  async function sendTo(binary: string | null, thread: string, text: string): Promise<boolean> {
    if (!thread.trim() || thread.startsWith("-") || thread.includes("\0")) {
      onFailure("Invalid T3 thread argument");
      return false;
    }
    const reason =
      binary !== null
        ? await sendNotice(binary, childEnv, thread, text, deadline).catch(
            () => "T3 send could not start",
          )
        : "T3 executable unavailable";
    if (reason === null) return true;
    onFailure(reason);
    return false;
  }

  return {
    database: databasePath(home),
    send: (thread, text) => sendTo(activeBinary(home), thread, text),
    // Resolve the executable before the service checks question safety.
    sendPrepared: (thread, text) => sendTo(prepared, thread, text),
  };
}
