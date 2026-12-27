import { accessSync, constants, readFileSync, statfsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

export function isExecutableTmpfs(mounts: readonly string[], root: string): boolean {
  const mount = mounts.findLast((line) => line.split(" ")[1] === root);
  const [, , type, options] = mount?.split(" ") ?? [];
  return type === "tmpfs" && options?.split(",").includes("noexec") === false;
}

function writableDir(path: string | undefined): string | undefined {
  if (path === undefined || path === "") return undefined;
  try {
    if (!statSync(path).isDirectory()) return undefined;
    accessSync(path, constants.W_OK | constants.X_OK);
    return path;
  } catch {
    return undefined;
  }
}

export function scratchChildEnv(
  folder?: string,
  base: NodeJS.ProcessEnv = process.env,
  managed?: string,
): NodeJS.ProcessEnv {
  const resolved = [
    folder,
    writableDir(base.AO_TEST_TMPDIR),
    base.TMPDIR,
    base.AO_SCRATCH_MANAGED_DIR,
  ].find((v): v is string => v !== undefined && v !== "");
  const env: NodeJS.ProcessEnv =
    resolved !== undefined
      ? { ...base, TMPDIR: resolved, TMP: resolved, TEMP: resolved, AO_TEST_TMPDIR: resolved }
      : { ...base };
  if (managed !== undefined) env.AO_SCRATCH_MANAGED_DIR = managed;
  return env;
}

export function scratchRoot(): string {
  for (const override of [process.env.AO_TEST_TMPDIR, process.env.TMPDIR]) {
    if (override !== undefined && override !== "") return resolve(override);
  }
  if (process.platform !== "linux") return tmpdir();

  let mounts: string[];
  try {
    mounts = readFileSync("/proc/self/mounts", "utf8").split("\n");
  } catch {
    return tmpdir();
  }
  for (const root of ["/run/agent-test-tmp", "/dev/shm"]) {
    if (!isExecutableTmpfs(mounts, root)) continue;
    try {
      accessSync(root, constants.W_OK | constants.X_OK);
      const { bavail, bsize } = statfsSync(root);
      if (bavail * bsize >= 2 ** 30) return root;
    } catch {
      continue;
    }
  }
  return tmpdir();
}
