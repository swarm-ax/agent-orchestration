import type * as p7a from "./entry-p7a.ts";
import * as p9a from "./entry-p9a.ts";
import * as ld from "./entry.ts";
import * as f from "./forge/entry.ts";
import { stopHold, type PolSlice, type PreSlice } from "./node-review-context.ts";
type Env = p9a.NodeLandingEnv;
type Ports = { envO: Env; realpath: (path: string) => string };
type Ctx = readonly [Record<string, unknown>, PreSlice, PolSlice];

export function confirmObservedStatus(
  { envO, realpath }: Ports,
  [a, pre, pol]: Ctx,
  app: Exclude<p7a.Approved, p7a.Stop>,
  em: (line: string) => void,
): number {
  const pf = pre.landingPreflight;
  if (!pf) {
    const missing = ld.stop(ld.HOLD + "rerun land-check");
    return stopHold(a, pre.gate, missing, "preflight", em);
  }
  const env: Env = Object.assign({}, envO, { out: em, assets: pre.assets });
  const adm = p9a.nodeAdmissionPorts(env, a, pre.decidedAssets);
  const ad = { raw: pre.replay, ledgerRealpath: realpath(pol.ledgerPath) };
  const qualifying = app.qualifying ? f.toPy(app.qualifying as unknown as ld.JsonObject) : null;
  const ready = app.ready.map((r) => f.toPy(r as unknown as ld.JsonObject));
  const { repo, ref, required } = pol.lp;
  const r1 = { repoDir: pre.repoDir, repo, ref, current: pf.current, required };
  const stop = f.confirmReviewedStatus(adm, a, ad, { ...r1, qualifying, ready });
  return stopHold(a, pre.gate, stop, "receipt-or-forge", em);
}
