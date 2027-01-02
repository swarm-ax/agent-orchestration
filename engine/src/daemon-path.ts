import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
export type Interpreter = { path: string; id: string };

/** Pre-effect refusal of a call that needs Python. */
export const PYTHON_UNAVAILABLE =
  "Python unavailable for deferred RPC; action: install python3 and restart the daemon";

/** The interpreter at this path now; a daemon compares it with the one it recorded at startup. */
export function interpreterAt(path: string): Interpreter | undefined {
  try {
    accessSync(path, constants.X_OK);
    const stat = statSync(path, { bigint: true });
    if (!stat.isFile()) return undefined;
    const file = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
    return { path, id: JSON.stringify([path, realpathSync(path), file]) };
  } catch {
    return undefined;
  }
}

// Keep the path as found: a virtual environment links the binary but loads its own packages.
export function interpreter(): Interpreter | undefined {
  const search = process.env.PATH;
  if (search === undefined) return undefined;
  for (const dir of search.split(":")) {
    if (!dir.startsWith("/") || dir.split("/").includes("..")) {
      if (process.platform !== "darwin") return undefined;
      // Let the kernel follow symlinks before "..". Only a missing candidate is safe to skip.
      try {
        const candidate = dir === "" ? "python3" : dir + "/python3";
        if (lstatSync(candidate, { throwIfNoEntry: false }) === undefined) continue;
      } catch {
        return undefined;
      }
      return undefined;
    }
    // Keep searching past an unusable entry, as execvp does.
    const found = interpreterAt(resolve(dir, "python3"));
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Whether this entry surely has no python3. Any other error than ENOENT leaves it unknown. */
function lacksPython(dir: string): boolean {
  if (!dir.startsWith("/") || dir.split("/").includes("..")) return false;
  try {
    statSync(resolve(dir, "python3"));
    return false;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ENOENT";
  }
}

/** The identity to compare: "" says PATH has no python3, `undefined` that it cannot be known. */
export function interpreterId(found: Interpreter | undefined): string | undefined {
  if (found !== undefined) return found.id;
  return (process.env.PATH ?? "").split(":").every(lacksPython) ? "" : undefined;
}

/** Whether this daemon may spawn or use Python under the current environment and interpreter identity. */
export function canUsePython(
  recorded: Interpreter | undefined,
  backend: "python" | "ts",
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    env.AO_ALLOW_PYTHON !== "0" &&
    (recorded === undefined
      ? backend === "python"
      : interpreterAt(recorded.path)?.id === recorded.id)
  );
}

export function socketPath(create = true): string {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("Unix user required");
  const runtime = process.env.XDG_RUNTIME_DIR;
  const dir = runtime !== undefined && runtime !== "" ? join(runtime, "ao") : `/tmp/ao-${uid}`;
  const path = join(dir, "d.sock");
  if (Buffer.byteLength(path) > 96)
    throw new Error(
      "Daemon socket path exceeds 96 bytes; action: set XDG_RUNTIME_DIR to a shorter private directory",
    );
  if (!existsSync(dir)) {
    if (!create) return path;
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if (!existsSync(dir)) throw error;
    }
  }
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== uid)
    throw new Error(
      `Unsafe daemon directory ${dir}; action: set XDG_RUNTIME_DIR to a private directory with a user-owned 0700 ao subdirectory`,
    );
  if ((stat.mode & 0o777) !== 0o700)
    throw new Error(`Unsafe daemon directory ${dir}; action: chmod 700 ${dir}`);
  return path;
}

// Observe creation permissions without changing the process-wide mask.
export function creationMode(path: string): number {
  if (process.platform === "linux") {
    const mask = readFileSync("/proc/self/status", "utf8").split("Umask:")[1]?.split("\n")[0];
    if (mask !== undefined) return 0o777 & ~Number.parseInt(mask.trim(), 8);
  }
  const probe = path + "." + randomUUID();
  const fd = openSync(probe, "wx", 0o777);
  try {
    unlinkSync(probe);
    return fstatSync(fd).mode & 0o777;
  } finally {
    closeSync(fd);
  }
}
