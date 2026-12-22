import { accessSync, constants, readFileSync, statfsSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

export function scratchRoot(): string {
  for (const override of [process.env.TMPDIR, process.env.AO_TEST_TMPDIR]) {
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
    const executableTmpfs = mounts.some((line) => {
      const [, mountPoint, type, options] = line.split(" ");
      return (
        mountPoint === root && type === "tmpfs" && options?.split(",").includes("noexec") === false
      );
    });
    if (!executableTmpfs) continue;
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
