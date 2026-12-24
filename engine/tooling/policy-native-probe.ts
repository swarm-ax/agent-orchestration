// Loads a declared policy with no field check, as the ledger and usage handlers do, and prints what
// it read. `policy-native.process.test.ts` builds this with scriptc: only a native build ran wrong.
import { Buffer } from "node:buffer";
import process from "node:process";

import { loadPolicy } from "../src/core/policy.ts";

const declared = Buffer.from("- Publish-mode: queue-on-publish\n");
const policy = loadPolicy(".", (file) =>
  file === ".agents/orchestration.md" ? new Uint8Array(declared) : undefined,
);
process.stdout.write(`${policy.found} ${policy.typed} ${policy.errors.length}\n`);
