// Native check of the record's privacy barrier: an interpolated defer reason reaches the file only
// as `other`. Prints `true` when that holds. argv[2] is a scratch folder.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

import { recordCall } from "../../src/slice-router/record.ts";

const root = process.argv[2] ?? "";
const value = ["private", "value", String(process.pid)].join("-");
const env: Record<string, string | undefined> = { XDG_STATE_HOME: root };
const argv = ["dispatch-check", "--ref", value];
for (const defer of [
  `prod-check ${value} path needs Python`,
  `follow-ups: ${value}`,
  `unexpected ${value}`,
])
  recordCall(env, argv, Date.now(), { defer });
const dir = join(root, "agent-orchestration", "engine-calls");
let text = "";
for (const file of readdirSync(dir)) text += readFileSync(join(dir, file), "utf8");
console.log(!text.includes(value) && text.split('"defer":"other"').length === 4);
