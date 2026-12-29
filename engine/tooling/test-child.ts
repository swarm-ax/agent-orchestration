import type { ChildProcess } from "node:child_process";

export interface ChildCloseResult {
  code: number | null;
  signal: NodeJS.Signals | null;
}

const CLOSED_PIPE_ERROR_CODES = new Set([
  "EPIPE",
  "ERR_STREAM_DESTROYED",
  "ERR_STREAM_WRITE_AFTER_END",
  "ECONNRESET",
]);

const guardedStdin = new WeakSet<NodeJS.WritableStream>();

function isClosedPipeError(err: unknown): boolean {
  if (typeof err !== "object" || err === null || !("code" in err)) return false;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" && CLOSED_PIPE_ERROR_CODES.has(code);
}

export function guardChildStdin(child: ChildProcess): void {
  const stdin = child.stdin;
  if (stdin === null || guardedStdin.has(stdin)) return;
  guardedStdin.add(stdin);
  stdin.on("error", (err: unknown) => {
    if (!isClosedPipeError(err)) throw err;
  });
}

export function safeEndStdin(child: ChildProcess, chunk?: string | Uint8Array): void {
  guardChildStdin(child);
  const stdin = child.stdin;
  if (stdin === null || stdin.destroyed || stdin.writableEnded) return;
  try {
    if (chunk === undefined) stdin.end();
    else stdin.end(chunk);
  } catch (err) {
    if (!isClosedPipeError(err)) throw err;
  }
}

export function waitForClose(child: ChildProcess): Promise<ChildCloseResult> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise<ChildCloseResult>((resolve, reject) => {
    const cleanup = (): void => {
      child.off("close", onClose);
      child.off("error", onError);
    };
    const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
      cleanup();
      resolve({ code, signal });
    };
    const onError = (err: Error): void => {
      cleanup();
      reject(err);
    };
    child.once("close", onClose);
    child.once("error", onError);
  });
}

export function closeAndWait(
  child: ChildProcess,
  chunk?: string | Uint8Array,
): Promise<ChildCloseResult> {
  const closed = waitForClose(child);
  safeEndStdin(child, chunk);
  return closed;
}
