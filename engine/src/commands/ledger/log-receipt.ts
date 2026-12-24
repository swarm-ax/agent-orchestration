// The `log` flags that describe the selection itself: `--rubric` and `--service-tier` on a select,
// `--effective` on a complete. Each is judged before the ledger is read; what Python refuses, or
// prices from the catalog, defers.
import { resolve } from "node:path";

import { text, type Flags } from "../../commands-ledger/argv.ts";
import { rubricOf } from "../../commands-routing/record-rows.ts";
import { pyRepr } from "../../core/entry.ts";
import { loadCatalog, norm, resolver } from "../../reviewer-selection/entry.ts";
import { skillFile } from "../../skill-dir.ts";
import { parsePme } from "../review/ledger-fields.ts";
import { deferNow, handled, type CommandResult } from "../shared/result.ts";
import { runKey } from "../shared/run-id.ts";
import type { LedgerMutationEnv } from "./common.ts";

export type Receipt = {
  rubric: object | undefined;
  effective: string | undefined;
  tier: string;
  multiplier: 1 | null;
  /** A `--run-id` this row does not store: Python refuses the call. */
  badRun: string | undefined;
};

/** `_canon_pme`: the rung with the catalog's model id, or the spelling where it names a route. */
function canonical(value: string, env: LedgerMutationEnv): string {
  const parsed = parsePme(value);
  if (parsed === undefined) return deferNow("--effective is refused or needs Python");
  const [provider, spelled, effort] = parsed;
  const assets = resolve(env.cwd, env.assetsPath);
  const resolved = resolver(loadCatalog(skillFile("catalog.yaml"), assets));
  const [model] = resolved(spelled, false, true);
  const routed = spelled.includes("/") || spelled.includes(":");
  let name = routed || resolved(spelled, true, true)[0] !== undefined ? spelled : norm(spelled);
  if (model !== undefined) {
    const id = model.get("id");
    if (typeof id !== "string") return deferNow("a model has no string id");
    const aliases = model.get("aliases");
    const lower = spelled.toLowerCase();
    const declared =
      Array.isArray(aliases) &&
      aliases.some((alias) => typeof alias === "string" && alias.toLowerCase() === lower);
    name = routed && declared && lower !== id.toLowerCase() ? spelled : id;
  }
  return `${provider}:${name}@${effort}`;
}

/** `_log_attempt_rungs` refuses a `--run-id` no row stores, before anything is written. */
export function refuseRun(run: string): CommandResult {
  const shape = "1\u2013200 characters matching [A-Za-z0-9._:/-]+";
  const invalid = `error: invalid --run-id ${pyRepr(run)}; expected a turn ID of ${shape} after up to four percent decodes (%XX)`;
  const action = "action: use a valid --run-id on an implementer select or a handback";
  return handled(1, [...(runKey(run) === undefined ? [invalid] : []), action]);
}

export function receiptOf(flags: Flags, env: LedgerMutationEnv, event: string): Receipt {
  const role = text(flags, "--role") || "implementer";
  // Only an implementer select stores `--run-id`; a handback outcome never gets here.
  const run = text(flags, "--run-id");
  const stored = event === "select" && role === "implementer" && runKey(run) !== undefined;
  const badRun = flags.has("--run-id") && !stored ? run : undefined;

  const rubric = text(flags, "--rubric");
  if (rubric !== "" && event !== "select") deferNow("--rubric off a select");
  // `fast` is priced from the catalog and the pool's probe; only these two need neither.
  const tier = text(flags, "--service-tier");
  if (tier !== "" && (event !== "select" || (tier !== "default" && tier !== "ultrafast")))
    deferNow("service tier needs Python");
  const effective = text(flags, "--effective");
  if (effective !== "" && event !== "complete") deferNow("--effective off a complete");
  return {
    rubric: rubric === "" ? undefined : Object.fromEntries(rubricOf(rubric)),
    effective: effective === "" ? undefined : canonical(effective, env),
    tier: tier === "" ? "default" : tier,
    multiplier: tier === "ultrafast" ? null : 1,
    badRun,
  };
}
