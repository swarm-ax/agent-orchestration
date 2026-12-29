import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { ENGINE_INPUT_FILES } from "./build-identity.ts";

// The fixture tests are at the import limit, so the lock they probe scratch folders with comes along.
export { tryLock } from "./scratch-dir.ts";

/** A placeholder for every file the input digest reads that a fixture checkout does not have yet. */
export function seedEngineInputs(engine: string): void {
  for (const file of ENGINE_INPUT_FILES) {
    const path = join(engine, file);
    mkdirSync(dirname(path), { recursive: true });
    if (!existsSync(path)) writeFileSync(path, "{}");
  }
}

export { ENGINE_INPUT_FILES, resolveBuildStamp } from "./build-identity.ts";
export function fakeZig(dir: string): string {
  writeFileSync(
    join(dir, "zig"),
    '#!/bin/sh\nfor arg; do case "$arg" in -femit-bin=*) echo fixture > "${arg#*=}";; esac; done\n',
    { mode: 0o755 },
  );
  return dir + ":" + (process.env.PATH ?? "");
}
