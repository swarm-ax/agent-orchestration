import { safeRef } from "../commands/ledger/attempt.ts";
import { appendPreflight } from "../commands/ledger/store.ts";
import { skillVersion } from "../commands/ops/usage-store.ts";
import { reviewWriter } from "../commands/review/review-append.ts";
import { pythonRegex } from "../parity/regex.ts";
import { dispatchAssetsBytes } from "./dispatch-ledger.ts";
import { unboundScope } from "./expected-scope.ts";
import {
  action,
  deferKeepingReason,
  type DispatchEnv,
  type DispatchResult,
  flagValue,
  handled,
  type readArgs,
  verificationOff,
} from "./result.ts";
import { observationAdvisory, settingsDeferral, verified } from "./verdict-settings.ts";
import { stampAndHarness } from "./verdict-stamp.ts";

type Args = ReturnType<typeof readArgs>;

const REF = pythonRegex(String.raw`^[a-zA-Z][a-zA-Z0-9_-]*\Z`);
const RUNG = pythonRegex(
  String.raw`^([a-zA-Z0-9._-]+:[a-zA-Z0-9._/-]+@(none|low|medium|high|xhigh|max|ultra))(?:,default|,)?\Z`,
);
const flags = ["--ref", "--expected", "--provider", "--model", "--effort", "--now", "--assets"];

export function plainExpected(
  args: Args,
  ref: string | undefined,
  expected: string | undefined,
): string | undefined {
  if (ref === undefined || !REF.test(ref) || !safeRef(ref) || expected === undefined)
    return undefined;
  if ([...args.flags.keys()].some((flag) => !flags.includes(flag))) return undefined;
  return RUNG.exec(expected)?.[1];
}

function prepare(args: Args, ref: string, rung: string, env: DispatchEnv) {
  const scope = unboundScope(args, ref, env);
  const { assets, assetsPath, vars, view } = scope;
  // An `off` check records no observation; the direct check answers it.
  if (verificationOff(assets)) return undefined;
  const { now, harness, aliasHarness } = stampAndHarness(args, vars, env.cwd, assetsPath);
  const settings = verified(
    { rung, service_tier: "default" },
    {
      provider: flagValue(args, "--provider"),
      model: flagValue(args, "--model"),
      effort: flagValue(args, "--effort"),
      tier: undefined,
      executed: undefined,
    },
    assets,
    assetsPath,
    undefined,
    aliasHarness,
  );
  const { missing, provider } = settings;
  const row = {
    event: "dispatch-check",
    ts: now,
    repo: scope.subject.repo,
    ref,
    result: "unverified",
    mismatches: [],
    missing,
    ...(["unknown", "unverified"].includes(harness.toLowerCase()) ? {} : { harness }),
    provider,
    provider_instance: provider,
    ref_identity: scope.subject.identity,
  };
  const write = reviewWriter(
    view.real,
    { map: assets, text: dispatchAssetsBytes(scope.journal, assetsPath)?.toString("utf8") ?? "" },
    { env: vars, skillVersion: skillVersion() },
  );
  appendPreflight(view.real);
  write.check();
  return {
    journal: scope.journal,
    row,
    write,
    status: `dispatch-check: unverified (${missing.join(", ")})`,
    advisory: harness === "t3" ? [observationAdvisory(settings, "")] : [],
  };
}

/** An unverified observation records one decision. Only a mismatch or a pass updates the gate. */
export function expectedObservation(
  args: Args,
  ref: string,
  rung: string,
  env: DispatchEnv,
): DispatchResult | undefined {
  let ready: ReturnType<typeof prepare>;
  try {
    ready = prepare(args, ref, rung, env);
    if (ready === undefined) return undefined;
    if (!ready.journal.verify({ invalidates: () => true })) throw new Error("state changed");
  } catch (error) {
    if (settingsDeferral(error)) return undefined;
    return deferKeepingReason(error, "state on disk");
  }
  const { row, write, status, advisory } = ready;
  try {
    write(row, () => undefined);
  } catch {
    // The writer may have created its permanent lock, rotated the ledger or written bytes.
    return handled(1, [status, action("restore ledger access and rerun the same check")]);
  }
  return handled(0, [status, ...advisory, action("record the unverified settings in the report")]);
}
