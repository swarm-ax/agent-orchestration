import { blankPathOption } from "../commands/shared/blank-path.ts";
import { helpText } from "../commands/shared/help.ts";
import { expectedRefusal, pristine } from "./expected-refusal.ts";
import { exclusiveObservation, normalizeObserved } from "./observed.ts";
import { isAscii, isPrintable, pyStrip } from "./pycompat.ts";
import { prepareReceiptInput, readReceipt, receiptAssets } from "./receipt-lookup.ts";
import {
  action,
  deferNow,
  type DispatchEnv,
  type DispatchResult,
  flagValue,
  guarded,
  handled,
  isDeferral,
  readArgs,
} from "./result.ts";
import { shorthandScope } from "./shorthand-scope.ts";
import { finalCheckout, finalFlags } from "./verdict-range.ts";
import { runVerdict } from "./verdict.ts";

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
  if (args.flags.has("--resumed")) deferNow("observed or resumed");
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

function selectionRefusal(args: ReturnType<typeof readArgs>, env: DispatchEnv): DispatchResult {
  const ref = flagValue(args, "--ref");
  const selection = flagValue(args, "--selection");
  if (args.positionals.length > 0 || ref === undefined || selection === undefined)
    deferNow("argparse decides");
  if (flagValue(args, "--expected") !== undefined) deferNow("exclusive flags");
  if (observation.some((name) => flagValue(args, name) === "")) deferNow("empty value");
  const role = flagValue(args, "--role");
  if (role !== undefined && !roles.includes(role)) deferNow("argparse choice");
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
  let found: ReturnType<typeof readReceipt>;
  let file: ReturnType<typeof normalizeObserved>;
  try {
    const assets = receiptAssets(checkout, prepared.assetsPath);
    file = normalizeObserved(args, checkout, assets, prepared.assetsPath);
    found = readReceipt(input, prepared, assets);
  } catch (error) {
    if (isDeferral(error)) throw error;
    return deferNow("receipt state needs Python");
  }
  if (typeof found === "string") return handled(1, [action(found)]);
  if (found.row.role === "orchestrator") deferNow("orchestrator receipt");
  if (!args.flags.has("--final-review")) {
    const scoped = shorthandScope(ref, found, checkout);
    if (scoped.status === "defer") deferNow(scoped.reason);
    if (scoped.status === "refuse") return handled(1, [action(scoped.message)]);
  }
  return runVerdict(args, found, checkout, file);
}

export function runDispatchCheck(argv: readonly string[], env: DispatchEnv): DispatchResult {
  if (blankPathOption(argv, ["--assets", "--catalog", "--ledger", "--repo-dir"]))
    return { status: "defer", reason: "blank path needs Python" };
  const help = helpText("dispatch-check", argv);
  if (help !== undefined) return { status: "handled", exitCode: 0, stdout: help, stderr: "" };
  return guarded(() => {
    const valued = ["--ref", "--expected", "--selection", "--ledger", "--now", ...observation];
    const args = readArgs(argv, [...valued, ...finalFlags], ["--resumed", "--final-review"]);
    if (args.flags.has("--selection")) return selectionRefusal(args, env);
    if ([...args.flags.keys()].some((name) => name !== "--ref" && name !== "--expected"))
      deferNow("an observation records a gate");
    const ref = flagValue(args, "--ref");
    const expected = flagValue(args, "--expected");
    if (args.positionals.length > 0 || ref === undefined || expected === undefined) {
      deferNow("argparse decides");
    }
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
