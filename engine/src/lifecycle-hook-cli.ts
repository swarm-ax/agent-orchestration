import { readFileSync } from "node:fs";

import {
  isHooksEnabled,
  MAX_PAYLOAD_BYTES,
  receiveLifecycleHook,
  resolveSnapshotPath,
} from "./lifecycle-events.ts";
import type {
  LifecycleEvent,
  LifecycleHarness,
  LifecycleReceiveResult,
  ReceiveOptions,
} from "./lifecycle-events.ts";
import { projectLifecycle } from "./lifecycle-projection.ts";
import type { LifecycleProjection } from "./lifecycle-projection.ts";

function parseArgs(argv: readonly string[]): ReceiveOptions & { project: boolean } {
  const options: ReceiveOptions & { project: boolean } = { project: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--project") {
      options.project = true;
    } else if (arg === "--harness") {
      const next = argv[index + 1];
      if (next === "claude" || next === "codex" || next === "generic") {
        options.harness = next satisfies LifecycleHarness;
      }
      index += 1;
    } else if (arg === "--snapshot-path") {
      const next = argv[index + 1];
      if (next !== undefined && next !== "") {
        options.snapshotPath = next;
      }
      index += 1;
    }
  }
  return options;
}

export function handleLifecycleCliInput(
  input: string,
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): LifecycleReceiveResult | LifecycleProjection {
  const options = parseArgs(argv);
  if (options.project) {
    const events: LifecycleEvent[] = [];
    for (const line of input.split("\n")) {
      const trimmed = line.trim();
      if (trimmed === "") continue;
      const result = receiveLifecycleHook(trimmed, env, options);
      if (result.ok) events.push(result.event);
    }
    return projectLifecycle(events);
  }
  return receiveLifecycleHook(input, env, options);
}

function readBoundedStdin(): string {
  const raw = readFileSync(0, "utf8");
  return raw.length > MAX_PAYLOAD_BYTES + 1 ? raw.slice(0, MAX_PAYLOAD_BYTES + 1) : raw;
}

if (import.meta.main) {
  const options = parseArgs(process.argv.slice(2));
  const output: LifecycleReceiveResult | LifecycleProjection = isHooksEnabled(process.env)
    ? handleLifecycleCliInput(readBoundedStdin(), process.argv.slice(2), process.env)
    : {
        ok: false,
        status: "disabled",
        reason: "hooks disabled via AO_HOOKS=0",
        fallback: true,
        fallback_mode: "snapshot",
        fallback_path: resolveSnapshotPath(process.env, options.snapshotPath),
      };
  process.stdout.write(JSON.stringify(output) + "\n");
}
