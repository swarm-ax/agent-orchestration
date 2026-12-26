// What a reviewer `select` decides before it reads the ledger whole, which is most of what a
// deferred call would otherwise pay for. It only defers, on what the holds would defer on anyway.
import { resolve } from "node:path";

import { requireNoOwnerDecision } from "./owner-answer.ts";
import { type HeldCall, type HeldItem, heldItem } from "./select-holds.ts";
import { loadSelectHost, type SelectHost } from "./select-host.ts";
import type { RoutingEnv } from "./types.ts";

export function loadHeldHost(
  call: HeldCall & { availableRaw?: string | undefined },
  env: RoutingEnv,
): { host: SelectHost; at: HeldItem | undefined } {
  let at: HeldItem | undefined;
  const raw = call.availableRaw ?? "";
  const file = raw.startsWith("@") ? raw.slice(1).trimStart() : "";
  const extraFiles = file === "" ? [] : [resolve(env.cwd, file)];
  const host = loadSelectHost(
    env,
    call.repoDir ?? "",
    (early) => {
      requireNoOwnerDecision(early, call.ref);
      at = heldItem(call, early, env);
    },
    { extraFiles },
  );
  return { host, at };
}
