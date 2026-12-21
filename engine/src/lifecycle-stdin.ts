import { Buffer } from "node:buffer";
import { fstatSync } from "node:fs";
import process from "node:process";

export type StdinRead = { ok: true; text: string } | { ok: false; reason: string };

// Hook stdin reader. The stream API waits for pipe data, where a synchronous read of a
// non-blocking fd 0 fails with EAGAIN once input outgrows the pipe or arrives in pieces. It stops
// as soon as more than `maxBytes` arrive, without waiting for EOF.
export async function readStdin(maxBytes = Number.POSITIVE_INFINITY): Promise<StdinRead> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    // A closed fd 0 throws EBADF here; the native stream would otherwise poll it forever.
    fstatSync(0);
    for await (const chunk of process.stdin) {
      const bytes: unknown = chunk;
      if (!(bytes instanceof Uint8Array)) continue;
      total += bytes.length;
      if (total > maxBytes) return { ok: false, reason: "payload exceeds size limit" };
      chunks.push(bytes);
    }
  } catch {
    return { ok: false, reason: "stdin read error" };
  }
  return { ok: true, text: Buffer.concat(chunks, total).toString("utf8") };
}
