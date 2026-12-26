import { pythonRegex } from "../../parity/regex.ts";
import { repoOf } from "../ledger/log-repo.ts";
import { Defer, defer } from "../review/node-round-helpers.ts";
import { parseField } from "../selection/policy-fields.ts";
import type { Json } from "./entry.ts";
import * as f from "./forge/entry.ts";

export { repoOf };

function rejectSpecial(name: string, key: string): void {
  if (name === "__proto__") defer(key);
}

export function retroField(key: string, raw: string, hasLanes: boolean): Json {
  if (key === "Retro land" && !hasLanes) return raw;
  try {
    if (parseField(key, raw, ".").errors.length) return defer(key);
    if (key === "Retro land") {
      const command = raw.startsWith("`") && raw.endsWith("`") ? raw.slice(1, -1).trim() : raw;
      if (!pythonRegex(String.raw`^[A-Za-z0-9_ ./=:{}-]+\Z`).test(command) || !command.trim())
        return defer(key);
      return command;
    }
    const value = f.pyJsonLoads(raw, key === "Retro" || key === "Retro lanes");
    if (!f.isDict(value)) return defer(key);
    const result: Record<string, Json> = {};
    for (const [name, item] of value) {
      rejectSpecial(name, key);
      if (item instanceof f.PyFloat && Number.isFinite(item.value)) result[name] = item.value;
      else if (
        item === null ||
        typeof item === "boolean" ||
        typeof item === "string" ||
        typeof item === "number"
      )
        result[name] = item;
      else return defer(key);
    }
    return result;
  } catch (error) {
    if (error instanceof Defer) throw error;
    return defer(key);
  }
}
