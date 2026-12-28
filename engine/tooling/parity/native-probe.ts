import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

import { cacheDirectory, scriptcCacheLimit, withBuildOutput } from "../native-build-cache.ts";

export function buildNativeProbe(
  engine: string,
  scratch: string,
  entry: string,
  binary: string,
): SpawnSyncReturns<string> {
  const cache = cacheDirectory(process.env.SCRIPTC_CACHE_DIR, join(scratch, "scriptc-cache"));
  const env = {
    ...process.env,
    TMPDIR: scratch,
    TMP: scratch,
    TEMP: scratch,
    SCRIPTC_CHECKER_SERVER: "0",
    SCRIPTC_CODEGEN_SERVER: "0",
    SCRIPTC_CACHE_DIR: cache,
    SCRIPTC_CACHE_MAX_MB: scriptcCacheLimit(),
    ZIG_LOCAL_CACHE_DIR: join(scratch, "zig-local"),
    ZIG_GLOBAL_CACHE_DIR: process.env.ZIG_GLOBAL_CACHE_DIR ?? join(scratch, "zig-global"),
  };
  const target = `${process.platform}-${process.arch}-dev`;
  return withBuildOutput(cache, scratch, entry, target, (staged, compilerState) => {
    const result = spawnSync(
      join(engine, "node_modules", ".bin", "scriptc"),
      [
        "build",
        entry,
        "--optimization",
        "dev",
        "--node-islands",
        "off",
        "--strip",
        "--no-keep-llvm",
        "-o",
        staged,
      ],
      {
        encoding: "utf8",
        env: { ...env, SCRIPTC_STATE_DIR: compilerState },
        cwd: engine,
        timeout: 300_000,
      },
    );
    if (result.status === 0) copyFileSync(staged, binary);
    return result;
  });
}
