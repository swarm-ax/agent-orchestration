import { lstatSync } from "node:fs";
import { join } from "node:path";

import { deferNow } from "../commands/shared/result.ts";
import { isAbsent } from "../commands/shared/sandbox.ts";
import { loadPolicy, type Policy, type PolicyFile } from "../core/policy.ts";
import { readRegularFile } from "../regular-file.ts";

/** The repository policy of `root`; a policy with errors, or one that is not a plain file, defers. */
export function openPolicy(root: string): Policy {
  const read = (file: PolicyFile): Uint8Array | undefined => {
    const path = join(root, file);
    if (isAbsent(path)) return undefined;
    const info = lstatSync(path);
    if (!info.isFile() || (info.mode & 0o444) === 0)
      return deferNow("repository policy is not a readable plain file");
    return readRegularFile(path);
  };
  const policy = loadPolicy(root, read);
  if (policy.errors.length > 0) deferNow("repository policy has errors");
  return policy;
}
