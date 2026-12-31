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

// Store.commit initializes even for a duplicate. _write_rows refreshes only for
// accepted rows, before opening the ledger. A failed refresh drops host_id.
export function receiptHost(
  env: RoutingEnv["env"],
  row: PyObject,
): { initialize: () => string; line: () => string; warning: () => string } {
  const initial = prepareHostId(env);
  const version = skillVersion();
  let warning = "";
  return {
    initialize: initial.ensure,
    warning: () => warning,
    line: () => {
      const event = new Map(row);
      try {
        event.set("host_id", prepareHostId(env).ensure());
      } catch {
        const path = hostIdPath(env);
        let action = "restore access to " + dirname(path);
        if (statSync(path, { throwIfNoEntry: false })?.isFile() === true)
          action +=
            " or move the invalid file aside with mv -- " +
            shellQuote(path) +
            " " +
            shellQuote(path + ".invalid");
        warning =
          "warning: host identity unavailable at " +
          path +
          ". " +
          action +
          ". To override, save this fixed value: export AO_HOST_ID=" +
          uuid() +
          "\n";
      }
      event.set("idempotency_key", uuid()).set("skill_version", version);
      return pyDumpsCompact(event) + "\n";
    },
  };
}
