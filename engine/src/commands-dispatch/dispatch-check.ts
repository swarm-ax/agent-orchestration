import { parseDispatchArgs, withRefAdvisory } from "./dispatch-argv.ts";
import {
  expectedObservation,
  expectedRefusal,
  plainExpected,
  pristine,
} from "./expected-refusal.ts";
import { exclusiveObservation, normalizeObserved, requireBinding } from "./observed.ts";
import { isAscii, isPrintable, pyStrip } from "./pycompat.ts";
import {
  openDispatchJournal,
  prepareReceiptInput,
  readReceiptWithHold,
  receiptAssets,
  rereadOnce,
  withArchiveMemo,
} from "./receipt-lookup.ts";
import {
  action,
  deferKeepingReason,
  deferNow,
  type DispatchEnv,
  type DispatchHooks,
  type DispatchResult,
  flagValue,
  guarded,
  handled,
  type readArgs,
} from "./result.ts";
import { matchesRepoName, shorthandScope } from "./shorthand-scope.ts";
import {
  finalCheckout,
  mismatchedImplementerRange,
  rangeRetry,
  unprovenForeignPull,
} from "./verdict-final.ts";
import { directObserved, runVerdict, type LoadedAttempt } from "./verdict.ts";

const observation = [
  "--worker-run",
  "--observed",
  "--harness",
  "--role",
  "--provider",
  "--model",
  "--effort",
  "--service-tier",
  "--executed-model",
];

function earlyArgDefers(args: ReturnType<typeof readArgs>, ref: string): void {
  const rawRepo = flagValue(args, "--repo-name");
  if (rawRepo !== undefined && (!isAscii(rawRepo) || !isPrintable(rawRepo))) deferNow("repo name");
  if (pyStrip(ref) === "" || !isPrintable(ref)) return;
  for (const name of observation) {
    const raw = flagValue(args, name);
    if (raw !== undefined && (!isAscii(raw) || !isPrintable(raw))) deferNow("observed value");
  }
  const tier = flagValue(args, "--service-tier");
  if (
    tier !== undefined &&
    !["", "default", "unknown", "unverified"].includes(pyStrip(tier).toLowerCase())
  )
    deferNow("a service tier other than default");
}

function refusedRef(
  ref: string,
  found: Parameters<typeof unprovenForeignPull>[1],
  checkout: DispatchEnv,
  repoDir: boolean,
): DispatchResult | undefined {
  // `--repo-dir` names the checkout whose remotes would prove the ref.
  const proving = repoDir ? { ...checkout, cwd: checkout.repoRoot } : checkout;
  const unproven = unprovenForeignPull(ref, found, proving);
  if (unproven !== undefined) return unproven;
  const scoped = shorthandScope(ref, found, checkout, repoDir);
  if (scoped.status === "defer") deferNow(scoped.reason);
  return scoped.status === "refuse" ? handled(1, [action(scoped.message)]) : undefined;
}

function receiptRangeRefusal(
  args: ReturnType<typeof readArgs>,
  receipt: ReturnType<typeof readReceiptWithHold>,
  checkout: DispatchEnv,
): DispatchResult | undefined {
  if (typeof receipt === "string" || "hold" in receipt) return undefined;
  return mismatchedImplementerRange(args, receipt, checkout);
}

function selectionRefusal(
  args: ReturnType<typeof readArgs>,
  env: DispatchEnv,
  hooks?: DispatchHooks,
): DispatchResult {
  const ref = flagValue(args, "--ref");
  const selection = flagValue(args, "--selection");
  if (args.positionals.length > 0 || ref === undefined || selection === undefined)
    deferNow("argparse decides");
  if (observation.some((name) => flagValue(args, name) === "")) deferNow("empty value");
  earlyArgDefers(args, ref);
  exclusiveObservation(args);
  const input = {
    ref,
    selection,
    ledger: flagValue(args, "--ledger"),
    now: flagValue(args, "--now"),
  };
  const prepared = prepareReceiptInput(input, env);
  const checkout = finalCheckout(args, env);
  const rawObs = flagValue(args, "--observed");
  const rawRepo = flagValue(args, "--repo-name");
  const repoName = rawRepo === undefined || rawRepo === "" ? undefined : rawRepo;
  const inferred = rawObs !== undefined && !args.flags.has("--worker-run");
  const checkRangeFirst =
    args.flags.has("--final-review") &&
    args.flags.has("--worker-run") &&
    rawObs !== undefined &&
    rawObs !== "-" &&
    repoName === undefined;
  const exactPause =
    !args.flags.has("--repo") && !args.flags.has("--repo-dir") && !args.flags.has("--repo-name");
  const loadAttempt = (): LoadedAttempt | DispatchResult => {
    const attemptArgs = { flags: new Map(args.flags), positionals: args.positionals };
    let found: ReturnType<typeof readReceiptWithHold>;
    let file: ReturnType<typeof normalizeObserved>;
    let assets: ReturnType<typeof receiptAssets>;
    try {
      const journal = openDispatchJournal(prepared, checkout, rawObs === "-" ? undefined : rawObs);
      assets = receiptAssets(checkout, prepared.assetsPath);
      if (!checkRangeFirst)
        file = normalizeObserved(attemptArgs, checkout, assets, prepared.assetsPath, inferred);
      found = readReceiptWithHold(
        input,
        prepared,
        assets,
        journal,
        checkout,
        false,
        hooks,
        exactPause,
      );
      if (checkRangeFirst) {
        // Python refuses an incompatible receipt range before decoding the observation.
        const refusal = receiptRangeRefusal(attemptArgs, found, checkout);
        if (refusal !== undefined) return refusal;
        file = normalizeObserved(attemptArgs, checkout, assets, prepared.assetsPath);
      }
    } catch (error) {
      return deferKeepingReason(error, "receipt state needs Python");
    }
    if (typeof found === "string")
      return repoName === undefined ? handled(1, [action(found)]) : deferNow("repo name");
    if ("hold" in found) return handled(0, [action(found.hold)]);
    requireBinding(found, file, inferred);
    const unranged = rangeRetry(attemptArgs, found);
    if (unranged !== undefined) {
      if (inferred && found.selectCount !== 0) deferNow("observed binding needs Python");
      return unranged;
    }
    if (
      found.row.role === "orchestrator" &&
      (found.row.exact_shorthand !== true || attemptArgs.flags.has("--final-review"))
    )
      deferNow("orchestrator receipt");
    if (repoName !== undefined) {
      if (found.row.exact_shorthand === true) deferNow("a shorthand receipt");
      if (!matchesRepoName(repoName, found.row.repo, assets))
        deferNow("the receipt is for another repository");
    }
    if (!attemptArgs.flags.has("--final-review")) {
      const refusal = refusedRef(ref, found, checkout, attemptArgs.flags.has("--repo-dir"));
      if (refusal !== undefined) return refusal;
    }
    return { args: attemptArgs, accepted: found, file };
  };
  const first = rereadOnce(loadAttempt);
  if ("status" in first) return first;
  return runVerdict(first, checkout, loadAttempt, hooks);
}

function withDispatchOptions(
  args: ReturnType<typeof readArgs>,
  defaultEnv: DispatchEnv,
): DispatchEnv {
  const assetsPath = flagValue(args, "--assets");
  if (
    assetsPath !== undefined &&
    (assetsPath.startsWith("~") ||
      assetsPath.includes("\0") ||
      assetsPath.split("/").includes(".."))
  )
    deferNow("dispatch assets path form");
  if (args.flags.has("--catalog")) deferNow("dispatch uses a custom catalog");
  if (args.flags.has("--idempotency-key")) deferNow("dispatch idempotency receipt");
  if (args.flags.has("--pay-per-use-approved")) deferNow("metered dispatch approval");
  return assetsPath === undefined ? defaultEnv : { ...defaultEnv, assetsPath };
}

function directFlagArgs(args: ReturnType<typeof readArgs>, ref: string): void {
  earlyArgDefers(args, ref);
  if (observation.some((name) => flagValue(args, name) === "")) deferNow("empty value");
}

function canRunDirectFlags(
  args: ReturnType<typeof readArgs>,
  plain: boolean,
  rung: string | undefined,
  ref: string | undefined,
  expected: string | undefined,
): boolean {
  return (
    !plain &&
    rung === undefined &&
    args.positionals.length === 0 &&
    ref !== undefined &&
    expected !== undefined &&
    !args.flags.has("--observed") &&
    !args.flags.has("--final-review")
  );
}

// `holdingIdentity` converts these defers into exit-3 holds under `AO_ALLOW_PYTHON=0`. On the newly
// ported flag-based `--expected` path, Python accepts these identity cases (exit 0) and uses its
// own action text for `repo_transfers`, so keep them as a plain deferral matching base behavior.
const DIRECT_FLAGS_IDENTITY_OR_TRANSFER = new Set([
  "repository transfers",
  "repo_transfers needs Python",
  "cap repository transfer",
  "preferences.review.repo_transfers requires Python",
  "local plan",
  "a local plan may move its rounds here",
  "no remote proves the ref",
  "other rows name the pull request",
  "other rows name the requested item",
  "two spellings of the ref",
  "repo name",
  "unverified ref identity",
  "local ref collision",
  "unverified review history",
  "ref_identity collision needs Python",
  "legacy ref collision needs Python",
  "non-local ref_identity needs Python",
  "mixed review ref spellings",
]);

function expectedCheck(
  args: ReturnType<typeof readArgs>,
  env: DispatchEnv,
  hooks?: DispatchHooks,
): DispatchResult {
  const ref = flagValue(args, "--ref");
  const expected = flagValue(args, "--expected");
  const plain = [...args.flags.keys()].every(
    (name) => name === "--ref" || name === "--expected" || name === "--full" || name === "--assets",
  );
  const rung = plainExpected(args, ref, expected);
  if (canRunDirectFlags(args, plain, rung, ref, expected) && ref !== undefined) {
    directFlagArgs(args, ref);
    const out = guarded(() =>
      withArchiveMemo(() => directObserved(args, finalCheckout(args, env), hooks)),
    );
    if (out.status === "defer" && DIRECT_FLAGS_IDENTITY_OR_TRANSFER.has(out.reason))
      return deferNow("an observation records a gate");
    return out;
  }
  if (!plain && rung === undefined) deferNow("an observation records a gate");
  if (args.positionals.length > 0 || ref === undefined || expected === undefined) {
    deferNow("argparse decides");
  }
  if (rung !== undefined && !pristine(env)) return expectedObservation(args, ref, rung, env);
  if (!plain) deferNow("an observation records a gate");
  if (!pristine(env)) deferNow("state on disk");
  if (!isAscii(ref)) deferNow("non-ASCII ref");
  if (pyStrip(ref) === "" || !isPrintable(ref)) {
    return handled(1, [action("pass a single-line item label with --ref")]);
  }
  const refusal = expectedRefusal(expected, env);
  if (refusal === undefined) deferNow("well-formed expected records a gate");
  return handled(1, [action(refusal)]);
}

export function runDispatchCheck(
  argv: readonly string[],
  defaultEnv: DispatchEnv,
  hooks?: DispatchHooks,
): DispatchResult {
  const parsed = parseDispatchArgs(argv, defaultEnv.env);
  if ("result" in parsed) return parsed.result;
  const { args } = parsed;
  const result = guarded(() => {
    const env = withDispatchOptions(args, defaultEnv);
    if (args.flags.has("--selection"))
      return withArchiveMemo(() => selectionRefusal(args, env, hooks));
    if (
      args.flags.has("--observed") &&
      args.flags.has("--expected") &&
      !args.flags.has("--worker-run")
    ) {
      earlyArgDefers(args, flagValue(args, "--ref") ?? "");
      exclusiveObservation(args);
      return withArchiveMemo(() => directObserved(args, finalCheckout(args, env), hooks));
    }
    return expectedCheck(args, env, hooks);
  });
  return parsed.advisory ? withRefAdvisory(result) : result;
}
