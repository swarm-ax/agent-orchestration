import { tmpdir } from "node:os";
import { join } from "node:path";

export function socketTempPrefix(prefix: string, temporaryDirectory = tmpdir()): string {
  const candidate = join(temporaryDirectory, prefix);
  return Buffer.byteLength(join(candidate + "XXXXXX", "d.sock")) < 95
    ? candidate
    : join("/tmp", prefix);
}
