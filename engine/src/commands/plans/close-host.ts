import { resolve } from "node:path";

import { preference } from "../../core/assets.ts";
import { openAssets } from "../../host/assets.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";
import { cachedOpenRefs, forgeRepo } from "./close-forge.ts";
import { checkEvidence, evidenceSpec, type EvidenceSpec } from "./close-store.ts";
import { checkPolicy, defaultHost, intPref, type Host } from "./host.ts";
import { requireSandbox, type PlansEnv } from "./plan-file.ts";
import { validPrefixes } from "./state-prefixes.ts";

export { retireDispatches } from "./completion-receipts.ts";
export { cachedOpenRefs, checkEvidence };

export type CloseOptions = Pick<Host, "prefixes" | "folded" | "unblocks" | "defaultRepo"> & {
  forgeBatch: number;
  evidence: EvidenceSpec;
};

export function closeOptions(env: PlansEnv): CloseOptions {
  const path = resolve(env.cwd, env.assetsPath);
  if (isAbsent(path)) {
    requireSandbox(env, true);
    const { prefixes, folded, unblocks } = defaultHost();
    return {
      prefixes,
      folded,
      unblocks,
      defaultRepo: undefined,
      forgeBatch: 100,
      evidence: evidenceSpec(undefined),
    };
  }
  const { board, raw } = openAssets(env, false, true);
  checkPolicy(env);
  const prefixes = preference(raw, "board.state_prefixes");
  if (prefixes !== undefined && validPrefixes(prefixes) === undefined)
    deferNow("custom plan states need Python");
  const named = preference(raw, "board.default_repo");
  return {
    ...board,
    defaultRepo: typeof named === "string" ? forgeRepo(named) : undefined,
    forgeBatch: intPref(raw, "forge_batch_size", 1, 100),
    evidence: evidenceSpec(preference(raw, "evidence_store")),
  };
}
