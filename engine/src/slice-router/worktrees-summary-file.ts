import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";

import { markWrite } from "./wrote.ts";

/** Publish the transient cache as a private replacement, even with a restrictive umask. */
export function publishWorktreeSummary(dir: string, name: string, data: string): void {
  const target = join(dir, name);
  markWrite(target);
  fs.mkdirSync(dir, { recursive: true });
  const temp = join(dir, ".orch-" + randomBytes(8).toString("hex"));
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, data);
      fs.fchmodSync(fd, 0o600);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, target);
  } catch (error) {
    fs.unlinkSync(temp);
    throw error;
  }
}
