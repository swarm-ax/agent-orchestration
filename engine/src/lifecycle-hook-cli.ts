import { readSync } from "node:fs";

import {
  fallbackResult,
  isHooksEnabled,
  MAX_PAYLOAD_BYTES,
  receiveLifecycleHook,
  resolveSnapshotPath,
} from "./lifecycle-events.ts";
import type {
  LifecycleHarness,
  LifecycleReceiveResult,
  ReceiveOptions,
} from "./lifecycle-events.ts";

const STDIN_CHUNK_BYTES = 16_384;

function parseArgs(argv: readonly string[]): ReceiveOptions {
  const options: ReceiveOptions = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--harness") {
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
): LifecycleReceiveResult {
  return receiveLifecycleHook(input, env, parseArgs(argv));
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
  let output: LifecycleReceiveResult;
  if (!isHooksEnabled(process.env)) {
    output = fallbackResult("disabled", "hooks disabled via AO_HOOKS=0", snapshotPath);
  } else {
    const stdin = readBoundedStdin(MAX_PAYLOAD_BYTES);
    output = stdin.ok
      ? handleLifecycleCliInput(stdin.text, argv, process.env)
      : fallbackResult("fallback", stdin.reason, snapshotPath);
  }
  process.stdout.write(JSON.stringify(output) + "\n");
}
