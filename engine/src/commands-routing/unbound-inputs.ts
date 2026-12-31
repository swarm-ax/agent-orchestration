import { lstatSync } from "node:fs";

import { text, type Flags } from "./argv.ts";
import { badPairs, type SelectInputs } from "./inputs.ts";
import { repoNamer } from "./record-identity.ts";
import { runInputs } from "./record-state.ts";
import { loadSelectHost } from "./select-host.ts";
import { deferNow, type RoutingEnv, type SelectContext } from "./types.ts";

const allowed = [
  "--assets",
  "--available",
  "--risk",
  "--complexity",
  "--implementer",
  "--run-id",
  "--role",
];
export type Offers = {
  pairs: string[];
  inputs: SelectInputs | undefined;
  context: SelectContext;
  paths: string[];
};
function unboundForm(flags: Flags, { pairs, paths }: Offers) {
  const role = text(flags, "--role");
  const implementer = text(flags, "--implementer");
  const runId = text(flags, "--run-id");
  const complexity = text(flags, "--complexity");
  const risk = text(flags, "--risk");
  if (
    !runId ||
    runId === "auto" ||
    !risk ||
    !complexity ||
    paths.length ||
    !pairs.length ||
    badPairs(pairs).length
  )
    return;
  if (
    ![...flags.keys()].every((key) => allowed.includes(key)) ||
    !flags.has("--available") ||
    text(flags, "--available").startsWith("@")
  )
    return;
  if (role !== "" && role !== (implementer ? "reviewer" : "implementer")) return;
  return {
    runId,
    complexity,
    risk,
    implementer,
    available: pairs,
    ref: "",
    ...(implementer ? {} : { trackedImplementer: true as const }),
  };
}

export function unboundInputs(
  flags: Flags,
  offers: Offers,
  env: RoutingEnv,
): {
  call: NonNullable<ReturnType<typeof unboundForm>>;
  host: ReturnType<typeof loadSelectHost>;
  harness: string;
  repo: string;
} {
  const call = unboundForm(flags, offers);
  if (!call || !offers.inputs || !env.repoRoot || env.env.TZ !== process.env.TZ)
    return deferNow("--run-id needs Python");
  const harness = offers.context.harness;
  const host = loadSelectHost(env, "", undefined, {
    inputs: offers.inputs,
    untracked: { harness },
  });
  if (host.pendingDefer !== undefined) deferNow(host.pendingDefer);
  if (
    host.assets.has("preferences") ||
    host.rows.length ||
    host.unranked.length ||
    host.pending.length
  )
    deferNow("unbound receipt with history or preferences");
  runInputs(call, host);
  const repo = repoNamer(host.assets, env)("");
  if (
    env.env.AO_LEDGER_CACHE !== "0" &&
    lstatSync(host.ledger, { throwIfNoEntry: false }) !== undefined
  )
    deferNow("selection cache update");
  return { call, host, harness, repo };
}
