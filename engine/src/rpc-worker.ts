import { once } from "node:events";
import process from "node:process";

import { executeRpc } from "./rpc-executor.ts";

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function reply(line: Buffer, durable: boolean | undefined, pipe: boolean): string {
  const tab = line.indexOf(9);
  let context: unknown = false;
  if (tab >= 0) {
    try {
      context = JSON.parse(decoder.decode(line.subarray(0, tab)));
    } catch {
      context = false;
    }
  }
  // Daemon lanes pass a durability argument. Dedicated workers inherit the caller's process state.
  return (
    (executeRpc(
      line.subarray(tab + 1),
      context,
      { durable, remote: durable !== undefined },
      pipe,
    ) ?? '{"status":"defer"}') + "\n"
  );
}

export async function rpcWorker(durable?: boolean, pipe = false): Promise<number> {
  const parts: Buffer[] = [];
  for await (const chunk of process.stdin) {
    if (!Buffer.isBuffer(chunk)) throw new Error("Expected binary RPC input");
    let start = 0;
    for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
      parts.push(chunk.subarray(start, end));
      if (!process.stdout.write(reply(Buffer.concat(parts), durable, pipe)))
        await once(process.stdout, "drain");
      parts.length = 0;
      start = end + 1;
    }
    if (start < chunk.length) parts.push(chunk.subarray(start));
  }
  if (parts.length) process.stdout.write(reply(Buffer.concat(parts), durable, pipe));
  return 0;
}
