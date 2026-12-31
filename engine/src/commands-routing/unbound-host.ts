import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { dirname } from "node:path";

import { shellQuote } from "../commands-dispatch/pycompat.ts";
import { pyDumpsCompact } from "../commands/landing/forge/executable.ts";
import type { PyObject } from "../commands/landing/forge/py-json.ts";
import { hostIdPath } from "../commands/ledger/host-dir.ts";
import { prepareHostId } from "../commands/ledger/store.ts";
import { skillVersion } from "../commands/ops/usage-store.ts";
import type { RoutingEnv } from "./types.ts";

const uuid = () => randomUUID().replaceAll("-", "");

const isFile = (path: string): boolean => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

// Python creates the identity before the lock and reads it again for an accepted row. Here one
// call under the lock does both. A failed read drops host_id and warns once.
export function receiptHost(
  env: RoutingEnv["env"],
  row: PyObject,
): { host: () => string | undefined; line: () => string; warning: () => string } {
  prepareHostId(env);
  // A value only Python can encode defers here, before the lock.
  pyDumpsCompact(row);
  const version = skillVersion();
  let warning = "";
  const host = (): string | undefined => {
    try {
      return prepareHostId(env).ensure();
    } catch {
      const path = hostIdPath(env);
      let action = "restore access to " + dirname(path);
      if (isFile(path))
        action +=
          " or move the invalid file aside with mv -- " +
          shellQuote(path) +
          " " +
          shellQuote(path + ".invalid");
      warning ||=
        "warning: host identity unavailable at " +
        path +
        ". " +
        action +
        ". To override, save this fixed value: export AO_HOST_ID=" +
        uuid() +
        "\n";
      return undefined;
    }
  };
  return {
    host,
    warning: () => warning,
    line: () => {
      const event = new Map(row);
      const id = host();
      if (id !== undefined) event.set("host_id", id);
      event.set("idempotency_key", uuid()).set("skill_version", version);
      return pyDumpsCompact(event) + "\n";
    },
  };
}
