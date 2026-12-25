// What a reviewer `select` decides before it reads the ledger whole, which is most of what a
// deferred call would otherwise pay for. It only defers, on what the holds would defer on anyway.
import { openPolicy } from "../host/policy.ts";
import { requireReadablePolicy } from "./assets-shape.ts";
import { requireNoOwnerDecision } from "./owner-answer.ts";
import { type HeldCall, type HeldItem, heldItem } from "./select-holds.ts";
import { loadSelectHost, type SelectHost } from "./select-host.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

export function requirePlainPolicy(root: string): void {
  let board: boolean;
  try {
    requireReadablePolicy(root);
    board = openPolicy(root).fields.has("Board");
  } catch {
    return deferNow("repository policy cannot be read");
  }
  if (board) deferNow("repository policy overrides Board options");
}

export function loadHeldHost(
  call: HeldCall,
  env: RoutingEnv,
): { host: SelectHost; at: HeldItem | undefined } {
  let at: HeldItem | undefined;
  const host = loadSelectHost(env, call.repoDir ?? "", (early) => {
    requireNoOwnerDecision(early, call.ref);
    at = heldItem(call, early, env);
  });
  return { host, at };
}
