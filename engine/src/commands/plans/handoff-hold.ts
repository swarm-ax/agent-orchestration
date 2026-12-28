import { dirname, join, resolve } from "node:path";

import { printable } from "../../host/text.ts";
import { writeCommandGate } from "../ledger/command-gate.ts";
import { gateDigest, gateLabel } from "../ledger/gate-rows.ts";
import type { CommandResult } from "../shared/result.ts";
import { parseNow, shown } from "./item-meta.ts";
import { planRepo } from "./plan-fields.ts";
import type { Plan, PlansEnv } from "./plan-file.ts";
import { itemHost, show } from "./read-host.ts";
import type { Request } from "./records.ts";

export function holdPendingRequest(env: PlansEnv, file: Plan, request: Request): CommandResult {
  const host = itemHost(env);
  const dispatch = `dispatch: ${shown(request.item, 60)} --dispatch ${shown(request.step, 80)}`;
  printable(dispatch, env.env);
  const resolved = { ...env, assetsPath: resolve(env.cwd, env.assetsPath) };
  const ledger = join(dirname(resolved.assetsPath), "ledger.jsonl");
  const repo = planRepo(file, host.defaultRepo);
  const notes = writeCommandGate(resolved, ledger, {
    gate: "item-dispatch",
    label: gateDigest([file.path, null]).slice(0, 12) + ":" + gateLabel(request.item),
    root: resolved.cwd,
    now: "",
    preciseNow: parseNow(undefined, resolved).local,
    ...(repo === undefined ? {} : { repo }),
    hold: { reason: "dispatch-reconcile" },
    inputs: null,
    omitInputs: true,
  });
  return show(env, [
    dispatch,
    ...notes,
    `request: ${request.key}`,
    "action: reconcile the printed dispatch request with the harness before sending again",
  ]);
}
