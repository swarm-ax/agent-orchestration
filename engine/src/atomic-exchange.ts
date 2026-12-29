import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import process from "node:process";

let payload = "";
let digest = "";

/** @public Called by the generated build entry, never from the environment. */
export function registerExchange(arch: string, base64: string, sha256: string): void {
  if (process.platform === "linux" && process.arch === arch) {
    payload = base64;
    digest = sha256;
  }
}

type Result = { ok: boolean; kind: string; code: string; message: string };

function failure(kind: string, code: string, message: string): Result {
  return { ok: false, kind, code, message };
}

/** @public Shared with the errno protocol tests. */
export function exchangeFailure(status: number | null, stderr: string): Result {
  if (status === 2) return failure("invalid", "EINVAL", "expected two distinct absolute paths");
  const code = stderr.split("(")[1]?.split(")")[0] ?? "EIO";
  const unsupported = ["ENOSYS", "EINVAL", "EOPNOTSUPP", "ENOTSUP", "EXDEV"].includes(code);
  return failure(unsupported ? "unsupported" : "error", code, stderr.trim());
}

/** @public Migration primitive, also exercised by the installed artifact probe. */
export function atomicExchange(a: string, b: string, end?: number): Result {
  if (!a.startsWith("/") || !b.startsWith("/")) return exchangeFailure(2, "");
  return execute([a, b], end);
}

export function scanLocks(dir: string, names: string[], end: number): Result {
  return execute(["--scan", dir, ...names], end);
}

function execute(args: string[], end?: number): Result {
  if (payload === "") return failure("unsupported", "ENOSYS", "no embedded Linux exchange helper");
  if (args.some((arg) => arg.includes("\0"))) return failure("invalid", "EINVAL", "NUL in path");
  let dir = "";
  try {
    dir = mkdtempSync("/tmp/ao-exchange-");
    const bin = dir + "/exchange";
    writeFileSync(bin, Buffer.from(payload, "base64"), { flag: "wx", mode: 0o700 });
    if (createHash("sha256").update(readFileSync(bin)).digest("hex") !== digest)
      return failure(
        "error",
        "DIGEST_MISMATCH",
        "extracted exchange helper failed SHA-256 verification",
      );
    const timeout = end === undefined ? 0 : Math.ceil(end - performance.now());
    if (end !== undefined && timeout <= 0) return failure("error", "ETIMEDOUT", "deadline elapsed");
    const run = spawnSync(bin, args, { env: {}, encoding: "utf8", timeout });
    if (args[0] === "--scan" && (run.status === 4 || run.status === 1))
      return failure("error", run.status === 4 ? "EBUSY" : "EIO", run.stderr);
    if (run.error !== undefined)
      return failure(
        "unsupported",
        (run.error as NodeJS.ErrnoException).code ?? "EIO",
        run.error.message,
      );
    return run.status === 0
      ? { ok: true, kind: "success", code: "", message: "" }
      : exchangeFailure(run.status, run.stderr);
  } catch (error) {
    return failure("error", (error as NodeJS.ErrnoException).code ?? "EIO", String(error));
  } finally {
    if (dir !== "") rmSync(dir, { recursive: true, force: true });
  }
}

export function checkExchange(): number {
  const dir = mkdtempSync("/tmp/ao-check-");
  try {
    const a = dir + "/a",
      b = dir + "/b";
    mkdirSync(a);
    writeFileSync(b, "data");
    const result = atomicExchange(a, b);
    console.log(JSON.stringify(result));
    return result.ok && statSync(b).isDirectory() && readFileSync(a, "utf8") === "data" ? 0 : 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
