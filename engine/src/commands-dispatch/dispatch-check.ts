import { blankPathOption } from "../commands/shared/blank-path.ts";
import { helpText } from "../commands/shared/help.ts";
import {
  checkContextChoices,
  contextFlags,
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
  readReceipt,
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
  readArgs,
} from "./result.ts";
import { matchesRepoName, shorthandScope } from "./shorthand-scope.ts";
import {
  finalCheckout,
  finalFlags,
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
const roles = ["implementer", "reviewer", "orchestrator"];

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

function selectionRefusal(
  args: ReturnType<typeof readArgs>,
  env: DispatchEnv,
  hooks?: DispatchHooks,
): DispatchResult {
  const ref = flagValue(args, "--ref");
  const selection = flagValue(args, "--selection");
  if (args.positionals.length > 0 || ref === undefined || selection === undefined)
    deferNow("argparse decides");
  if (flagValue(args, "--expected") !== undefined) deferNow("exclusive flags");
  if (observation.some((name) => flagValue(args, name) === "")) deferNow("empty value");
  const role = flagValue(args, "--role");
  if (role !== undefined && !roles.includes(role)) deferNow("argparse choice");
  checkContextChoices(args);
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
  const loadAttempt = (): LoadedAttempt | DispatchResult => {
    const attemptArgs = { flags: new Map(args.flags), positionals: args.positionals };
    let found: ReturnType<typeof readReceipt>;
    let file: ReturnType<typeof normalizeObserved>;
    let assets: ReturnType<typeof receiptAssets>;
    try {
      const journal = openDispatchJournal(prepared, checkout, rawObs === "-" ? undefined : rawObs);
      assets = receiptAssets(checkout, prepared.assetsPath);
      if (!checkRangeFirst)
        file = normalizeObserved(attemptArgs, checkout, assets, prepared.assetsPath, inferred);
      found = readReceipt(input, prepared, assets, journal, checkout, false, hooks);
      if (checkRangeFirst) {
        // Python refuses an incompatible receipt range before decoding the observation.
        if (typeof found !== "string") {
          const refusal = mismatchedImplementerRange(attemptArgs, found, checkout);
          if (refusal !== undefined) return refusal;
        }
        file = normalizeObserved(attemptArgs, checkout, assets, prepared.assetsPath);
      }
    } catch (error) {
      return deferKeepingReason(error, "receipt state needs Python");
    }
    if (typeof found === "string")
      return repoName === undefined ? handled(1, [action(found)]) : deferNow("repo name");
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

export function runDispatchCheck(
  argv: readonly string[],
  env: DispatchEnv,
  hooks?: DispatchHooks,
): DispatchResult {
  if (blankPathOption(argv, ["--assets", "--catalog", "--ledger", "--repo-dir"]))
    return { status: "defer", reason: "blank path needs Python" };
  const help = helpText("dispatch-check", argv);
  if (help !== undefined) return { status: "handled", exitCode: 0, stdout: help, stderr: "" };
  return guarded(() => {
    const valued = [
      "--ref",
      "--expected",
      "--selection",
      "--repo-name",
      "--ledger",
      "--now",
      ...observation,
      ...contextFlags,
    ];
    const args = readArgs(
      argv,
      [...valued, ...finalFlags],
      ["--resumed", "--final-review", "--full"],
    );
    if (args.flags.has("--selection"))
      return withArchiveMemo(() => selectionRefusal(args, env, hooks));
    if (
      args.flags.has("--observed") &&
      args.flags.has("--expected") &&
      !args.flags.has("--worker-run")
    ) {
      checkContextChoices(args);
      earlyArgDefers(args, flagValue(args, "--ref") ?? "");
      exclusiveObservation(args);
      return withArchiveMemo(() => directObserved(args, finalCheckout(args, env), hooks));
    }
    const ref = flagValue(args, "--ref");
    const expected = flagValue(args, "--expected");
    const plain = [...args.flags.keys()].every(
      (name) => name === "--ref" || name === "--expected" || name === "--full",
    );
    const rung = plainExpected(args, ref, expected);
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
  });
}
