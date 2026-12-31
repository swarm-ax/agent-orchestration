import { parseDispatchArgs, withRefAdvisory } from "./dispatch-argv.ts";
import {
  expectedObservation,
  expectedRefusal,
  plainExpected,
  pristine,
} from "./expected-refusal.ts";
import { normalizeObserved, observedFile, requireBinding } from "./observed.ts";
import { pausedHold } from "./pause-hold.ts";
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
  type readArgs,
} from "./result.ts";
import { namedRepository, plainRefusal } from "./verdict-claim.ts";
import {
  finalCheckout,
  finalRange,
  mismatchedImplementerRange,
  rangeRetry,
} from "./verdict-final.ts";
import { directObserved, runVerdict, type LoadedAttempt } from "./verdict.ts";

const named = ["--worker-run", "--harness", "--observed"];

/** Values the receipt path compares or repeats in a command, in a form it does not model. */
function earlyArgDefers(args: ReturnType<typeof readArgs>, ref: string): void {
  if (["--worker-run", "--harness"].some((name) => flagValue(args, name) === ""))
    deferNow("empty value");
  const rawRepo = flagValue(args, "--repo-name");
  if (rawRepo !== undefined && (!isAscii(rawRepo) || !isPrintable(rawRepo)))
    deferNow("--repo-name text");
  if (pyStrip(ref) === "" || !isPrintable(ref)) return;
  for (const name of named) {
    const raw = flagValue(args, name);
    if (raw !== undefined && (!isAscii(raw) || !isPrintable(raw))) deferNow("observed value");
  }
}

/** Python's identity admission can hold a pull request receipt for a local plan that reviewed the
 * same range. Such a plan needs an `implementation` and a `review-round` row; which rows form one
 * is not modelled. A shorthand receipt has its own check in `shorthandScope`. */
function requireNoLocalPlan(found: ReturnType<typeof readReceipt>): void {
  if (typeof found === "string" || found.row.exact_shorthand === true) return;
  const { entries } = found.view;
  const has = (event: string): boolean => entries.some(({ row }) => row.event === event);
  if (has("implementation") && has("review-round")) deferNow("local plan");
}

/** Python refuses an incompatible receipt range before decoding the observation. */
function receiptRangeRefusal(
  args: ReturnType<typeof readArgs>,
  found: ReturnType<typeof readReceipt>,
  checkout: DispatchEnv,
): DispatchResult | undefined {
  if (typeof found === "string") return undefined;
  return rangeRetry(args, found, checkout) ?? mismatchedImplementerRange(args, found, checkout);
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
  earlyArgDefers(args, ref);
  const input = {
    ref,
    selection,
    ledger: flagValue(args, "--ledger"),
    now: flagValue(args, "--now"),
  };
  const prepared = prepareReceiptInput(input, env);
  const checkout = finalCheckout(args, env, true);
  const rawObs = flagValue(args, "--observed");
  const rawRepo = flagValue(args, "--repo-name");
  const repoName = rawRepo === undefined || rawRepo === "" ? undefined : rawRepo;
  const inferred = rawObs !== undefined && !args.flags.has("--worker-run");
  const use = inferred ? "first" : "bound";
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
      const journal = openDispatchJournal(prepared, checkout, observedFile(rawObs, checkout));
      assets = receiptAssets(checkout, prepared.assetsPath);
      if (!checkRangeFirst)
        file = normalizeObserved(attemptArgs, checkout, assets, prepared.assetsPath, use);
      found = readReceipt(input, prepared, assets, journal, checkout, false, hooks);
      requireNoLocalPlan(found);
      if (checkRangeFirst) {
        const refusal = receiptRangeRefusal(attemptArgs, found, checkout);
        if (refusal !== undefined) return refusal;
        file = normalizeObserved(attemptArgs, checkout, assets, prepared.assetsPath);
      }
    } catch (error) {
      return deferKeepingReason(error, "receipt state needs Python");
    }
    if (typeof found === "string")
      return repoName === undefined
        ? handled(1, [action(found)])
        : deferNow("--repo-name without its receipt");
    requireBinding(attemptArgs, found, file, inferred);
    const unranged = rangeRetry(attemptArgs, found, checkout);
    if (unranged !== undefined) {
      if (inferred && found.selectCount !== 0) deferNow("observed binding needs Python");
      return unranged;
    }
    // The receipt does not answer an incomplete range: it still needs both ends.
    finalRange(attemptArgs);
    if (found.row.role === "orchestrator" && attemptArgs.flags.has("--final-review"))
      deferNow("orchestrator receipt");
    const held = namedRepository(ref, repoName, attemptArgs.flags, found, checkout);
    if (held !== undefined) return held;
    if (!attemptArgs.flags.has("--final-review")) {
      const byName = repoName !== undefined;
      const refusal = plainRefusal(ref, found, attemptArgs.flags, checkout, byName);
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
  if (assetsPath?.includes("\0") === true) deferNow("dispatch assets path form");
  if (flagValue(args, "--catalog")?.includes("\0") === true) deferNow("dispatch catalog path form");
  if (args.flags.has("--idempotency-key")) deferNow("dispatch idempotency receipt");
  if (assetsPath === undefined) return defaultEnv;
  // Python opens a `~` that the shell left alone as a directory of that name, and a `..` after a
  // missing one fails there while a lexical join drops both.
  if (assetsPath.startsWith("~") && assetsPath.split("/").includes(".."))
    deferNow("dispatch assets path form");
  const literal = assetsPath.startsWith("~") ? `${defaultEnv.cwd}/${assetsPath}` : assetsPath;
  return { ...defaultEnv, assetsPath: literal };
}

// Python accepts these identity cases on the flag-based `--expected` path (exit 0) and words
// `repo_transfers` itself, so they all stay one plain deferral, never a `holdingIdentity` hold.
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
  "the receipt is for another repository",
  "unverified ref identity",
  "local ref collision",
  "unverified review history",
  "ref_identity collision needs Python",
  "legacy ref collision needs Python",
  "non-local ref_identity needs Python",
  "mixed review ref spellings",
]);

/** `--expected`, whose identity doubts Python settles itself: none of them is a hold. */
function directCheck(
  args: ReturnType<typeof readArgs>,
  env: DispatchEnv,
  hooks?: DispatchHooks,
): DispatchResult {
  const out = guarded(() =>
    withArchiveMemo(() => directObserved(args, finalCheckout(args, env), hooks)),
  );
  return out.status === "defer" && DIRECT_FLAGS_IDENTITY_OR_TRANSFER.has(out.reason)
    ? deferNow("an observation records a gate")
    : out;
}

function expectedCheck(
  args: ReturnType<typeof readArgs>,
  env: DispatchEnv,
  hooks?: DispatchHooks,
): DispatchResult {
  const ref = flagValue(args, "--ref");
  const expected = flagValue(args, "--expected");
  if (args.positionals.length > 0 || ref === undefined || expected === undefined)
    deferNow("argparse decides");
  if (!pristine(env)) {
    const rung = plainExpected(args, ref, expected);
    const recorded = rung === undefined ? undefined : expectedObservation(args, ref, rung, env);
    if (recorded !== undefined) return recorded;
    // A final review binds the turn of its observation.
    if (
      args.flags.has("--final-review") &&
      (args.flags.has("--worker-run") || !args.flags.has("--observed"))
    )
      deferNow("an observation records a gate");
    return directCheck(args, env, hooks);
  }
  const plain = [...args.flags.keys()].every((name) =>
    ["--ref", "--expected", "--full", "--assets"].includes(name),
  );
  if (!plain) deferNow("an observation records a gate");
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
  const parsed = parseDispatchArgs(argv, defaultEnv.env, defaultEnv.harnessArgv);
  if ("result" in parsed) return parsed.result;
  const { args } = parsed;
  if (defaultEnv.globalHarness !== undefined && !args.flags.has("--harness"))
    args.flags.set("--harness", defaultEnv.globalHarness);
  const result = guarded(() => {
    const env = withDispatchOptions(args, defaultEnv);
    // Python checks the pause before it reads the receipt or the observation.
    const held = pausedHold(args, env);
    if (held !== undefined) return held;
    if (args.flags.has("--selection"))
      return withArchiveMemo(() => selectionRefusal(args, env, hooks));
    return expectedCheck(args, env, hooks);
  });
  return parsed.advisory ? withRefAdvisory(result) : result;
}
