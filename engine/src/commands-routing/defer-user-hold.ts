// `orch.py defer --user-hold`: owner-requested hold validation, resume follow-up recording,
// and gate recording (`defer` override pass + `defer-work` owner-hold).
import type { YamlMap } from "../core/yaml.ts";
import * as models from "../reviewer-selection/entry.ts";
import { deferStamp, stampNow } from "./defer-gate-digest.ts";
import { loadDeferHost } from "./defer-gate-host.ts";
import { gateRepo, isSharedDefer, precheckGate } from "./defer-gate-io.ts";
import { GATE_RECORD_WARNING, deferGatePorts, recordGate, type Gate } from "./defer-gate-ports.ts";
import { isAssetsTargetError, prepareResumeFollowup } from "./defer-hold-io.ts";
import { afterProblem, validateNeeds, yamlStr } from "./defer-needs.ts";
import { selectionActionLines, type SelectedPlan } from "./defer-plan.ts";
import { action, deferNow, handled, type RoutingEnv, type RoutingResult } from "./types.ts";

export type UserHoldCall = {
  ref: string;
  needs: string;
  after: string | undefined;
  onRecovery: boolean;
  hasSelectionFlags: boolean;
  ledger: string | undefined;
  nowFlag: string | undefined;
  present: boolean;
  argv: readonly string[];
  selected?: SelectedPlan | undefined;
};

const refuse = (problem: string, next: string): RoutingResult =>
  handled(1, ["error: " + problem, action(next)]);

function hasInstanceCaps(assets: YamlMap | null): boolean {
  const providers = assets?.get("providers");
  if (!Array.isArray(providers)) return false;
  return providers.some(
    (p) =>
      p instanceof Map &&
      yamlStr(p.get("id")) !== "" &&
      typeof p.get("max_concurrent") === "number" &&
      (p.get("max_concurrent") as number) > 0,
  );
}

function holdCommit(call: UserHoldCall, env: RoutingEnv): RoutingResult {
  if (call.hasSelectionFlags)
    return refuse(
      "defer --user-hold does not accept selection or --pool-busy flags",
      "rerun defer --user-hold with --ref, --needs (and optional --after / --on-recovery)",
    );
  const rawNeeds = call.needs.trim();
  if (rawNeeds === "")
    return refuse(
      "defer --user-hold requires --needs (e.g. provider:<id>/<tier>)",
      "rerun defer --user-hold with --needs provider:<id>/<tier> (and optional --after <ISO>)",
    );
  const badAfter = call.after === undefined ? undefined : afterProblem(call.after);
  if (badAfter !== undefined)
    return refuse(
      badAfter,
      "rerun defer --user-hold with an ISO --after timestamp (e.g. 2026-11-23T08:02:00+00:00)",
    );
  const stamp = deferStamp(call.nowFlag, env);
  const host = loadDeferHost(call.present, env, call.ref, stampNow(stamp));
  const { folder, assetsMap, assetsText, catalog } = host;
  if (hasInstanceCaps(assetsMap)) deferNow("instance caps need Python");
  const hasAfter = call.after !== undefined && call.after !== "";
  const checked = validateNeeds(rawNeeds, catalog, assetsMap, hasAfter);
  if (checked.error !== undefined || checked.canon === undefined)
    return refuse(
      checked.error ?? "invalid --needs",
      "rerun defer --user-hold with a valid --needs (e.g. provider:<id>/<tier>, tier T1-T4, family, or model id)",
    );
  const ledger =
    call.ledger === undefined
      ? `${folder}/ledger.jsonl`
      : call.ledger.startsWith("/")
        ? call.ledger
        : `${env.cwd}/${call.ledger}`;
  const repo = gateRepo(assetsMap, env);
  const now = precheckGate(
    { ledger, assets: { map: assetsMap ?? new Map(), text: assetsText }, env, ref: call.ref, repo },
    stamp,
  );
  const edit = prepareResumeFollowup(env, assetsMap, assetsText, {
    ref: call.ref,
    needs: checked.canon,
    after: call.after,
    onRecovery: call.onRecovery,
    stamp,
    argv: call.argv,
  });
  if (!host.journal.verify()) deferNow("the host changed meanwhile");
  edit.commit();
  const gateNotes: string[] = [];
  const ports = deferGatePorts(
    ledger,
    { map: assetsMap ?? new Map(), text: assetsText },
    env,
    gateNotes,
  );
  const base = (name: string): Gate => ({
    gate: name,
    label: call.ref,
    repo: () => repo,
    now: () => now,
    inputs: () => null,
    retryAfter: null,
    grants: new Map(),
  });
  try {
    recordGate(ports, { ...base("defer"), manual: "override" }, null);
    recordGate(ports, base("defer-work"), { reason: "owner-hold", followups: edit.followups });
  } catch (error) {
    if (error instanceof models.Defer || isSharedDefer(error) !== undefined)
      gateNotes.push(GATE_RECORD_WARNING);
    else throw error;
  }
  const fuMsg = edit.inPlace
    ? "follow-up in place: schedule its wakeup"
    : "follow-up recorded: schedule its wakeup";
  return handled(0, [
    ...checked.notes,
    edit.line,
    ...gateNotes,
    ...selectionActionLines(call.selected, `hold ${call.ref} as the user asked; ${fuMsg}`, true),
  ]);
}

export function runDeferUserHold(call: UserHoldCall, env: RoutingEnv): RoutingResult {
  try {
    return holdCommit(call, env);
  } catch (error) {
    if (error instanceof models.Defer || isAssetsTargetError(error)) return deferNow(error.message);
    const why = isSharedDefer(error);
    if (why !== undefined) return deferNow(why);
    throw error;
  }
}
