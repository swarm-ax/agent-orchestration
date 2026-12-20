import { readSync } from "node:fs";

import {
  fallbackResult,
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

const MAX_PROJECT_BYTES = 4 * 1024 * 1024;
const MAX_PROJECT_LINES = 10_000;
const STDIN_CHUNK_BYTES = 16_384;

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
  const snapshotPath = resolveSnapshotPath(env, options.snapshotPath);
  if (!isHooksEnabled(env)) {
    return fallbackResult("disabled", "hooks disabled via AO_HOOKS=0", snapshotPath);
  }
  if (options.project) {
    if (Buffer.byteLength(input, "utf8") > MAX_PROJECT_BYTES) {
      return fallbackResult("fallback", "projection input exceeds size limit", snapshotPath);
    }
    const lines = input
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
    if (lines.length > MAX_PROJECT_LINES) {
      return fallbackResult("fallback", "projection input exceeds line limit", snapshotPath);
    }
    const events: LifecycleEvent[] = [];
    let droppedRows = 0;
    for (const line of lines) {
      const result = receiveLifecycleHook(line, env, options);
      if (result.ok) events.push(result.event);
      else droppedRows += 1;
    }
    if (events.length === 0 && droppedRows > 0) {
      return fallbackResult(
        "fallback",
        `all projection rows invalid (${droppedRows} dropped)`,
        snapshotPath,
      );
    }
    return projectLifecycle(events, droppedRows);
  }
  return receiveLifecycleHook(input, env, options);
}

type StdinRead = { ok: true; text: string } | { ok: false; reason: string };

function readBoundedStdin(maxBytes: number): StdinRead {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    while (totalBytes <= maxBytes) {
      const remaining = maxBytes + 1 - totalBytes;
      const chunk = Buffer.allocUnsafe(Math.min(STDIN_CHUNK_BYTES, remaining));
      const read = readSync(0, chunk, 0, chunk.length, null);
      if (read === 0) break;
      totalBytes += read;
      if (totalBytes > maxBytes) {
        return { ok: false, reason: "payload exceeds size limit" };
      }
      chunks.push(read === chunk.length ? chunk : chunk.subarray(0, read));
    }
  } catch {
    return { ok: false, reason: "stdin read error" };
  }
  return { ok: true, text: Buffer.concat(chunks, totalBytes).toString("utf8") };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const options = parseArgs(argv);
  const snapshotPath = resolveSnapshotPath(process.env, options.snapshotPath);
  let output: LifecycleReceiveResult | LifecycleProjection;
  if (!isHooksEnabled(process.env)) {
    output = fallbackResult("disabled", "hooks disabled via AO_HOOKS=0", snapshotPath);
  } else {
    const maxBytes = options.project ? MAX_PROJECT_BYTES : MAX_PAYLOAD_BYTES;
    const stdin = readBoundedStdin(maxBytes);
    output = stdin.ok
      ? handleLifecycleCliInput(stdin.text, argv, process.env)
      : fallbackResult(
          "fallback",
          options.project && stdin.reason === "payload exceeds size limit"
            ? "projection input exceeds size limit"
            : stdin.reason,
          snapshotPath,
        );
  }
  process.stdout.write(JSON.stringify(output) + "\n");
}
