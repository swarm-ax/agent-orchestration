import { pyRepr } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { skillFile } from "../../skill-dir.ts";
import { shellQuote } from "../../supervision/text.ts";
import { closestMatch } from "../ledger/log-refusals.ts";
import { REVIEW_ROUND_SPEC, type Action } from "../shared/namespace-specs.ts";
import { parseReviewRound as parseRaw } from "../shared/namespace.ts";
import type { ScopeCommandResult } from "./scope-cli.ts";

const ASCII = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);
const REVIEW_FLAGS = new Map(
  REVIEW_ROUND_SPEC.actions.flatMap((action) =>
    action.flags.map((flag) => [flag, action] as const),
  ),
);
// Options declared with `help=argparse.SUPPRESS` in Python's `review-round` parser; keep them
// out of `did you mean` hints without setting `suppress` on the shared namespace spec.
const REVIEW_HIDDEN = new Set([
  "--full",
  "--assets",
  "--now",
  "--catalog",
  "--available",
  "--selection",
  "--adjudicate",
  "--brief",
  "--cap",
  "--close-and-redesign",
  "--land",
  "--adapter",
  "--target",
  "--risk",
  "--wait-checks",
  "--merge-method",
  "--attestation",
  "--ledger",
  "--idempotency-key",
]);
const REVIEW_VISIBLE = [
  "-h",
  "--help",
  ...REVIEW_ROUND_SPEC.actions
    .filter((action) => action.suppress !== true)
    .flatMap((action) => action.flags)
    .filter((flag) => !REVIEW_HIDDEN.has(flag)),
];

export function parseReviewRoundWithHints(
  argv: readonly string[],
  env: { readonly cwd?: string; readonly home?: string | undefined },
): ReturnType<typeof parseRaw> {
  const parsed = parseRaw(["review-round", ...argv], env);
  if (parsed.status === "defer" && parsed.reason === "flag needs argparse") {
    const refusal = unrecognizedReviewRound(argv);
    if (refusal !== undefined) return refusal;
  }
  return parsed;
}

function consumeKnown(
  action: Action,
  argv: readonly string[],
  at: number,
  inline: string | undefined,
): number | undefined {
  if (action.kind === "store_true") return inline === undefined ? at : undefined;
  if (action.kind === "append_opt" && inline === undefined)
    return (argv[at + 1] ?? "-").startsWith("-") ? at : at + 1;
  const value = inline ?? argv[at + 1];
  if (value === undefined || (inline === undefined && value.startsWith("-"))) return undefined;
  if (action.choices !== undefined && !action.choices.includes(value)) return undefined;
  if (action.int === true || action.path === true) return undefined;
  return inline === undefined ? at + 1 : at;
}

function formatUnknown(unknown: readonly string[]): ScopeCommandResult {
  const hints = new Set<string>();
  for (const token of unknown) {
    const flag = token.split("=", 1)[0] ?? "";
    if (!flag.startsWith("--")) continue;
    const match = closestMatch(flag, REVIEW_VISIBLE, 0.8);
    hints.add(
      match === undefined
        ? `see ${["python3", skillFile("scripts/orch.py"), "review-round", "--help"].map(shellQuote).join(" ")} for supported flags`
        : `unknown flag ${pyRepr(flag)}; did you mean ${pyRepr(match)}?`,
    );
  }
  return {
    status: "handled",
    exitCode: 2,
    stdout: "",
    stderr:
      [
        "usage: orch.py [-h] <command> ...",
        `orch.py: error: unrecognized arguments: ${unknown.join(" ")}`,
        ...hints,
      ].join("\n") + "\n",
  };
}

function unrecognizedReviewRound(argv: readonly string[]): ScopeCommandResult | undefined {
  const seen = new Set<string>();
  const unknown: string[] = [];
  for (let at = 0; at < argv.length; at++) {
    const token = argv[at] ?? "";
    if (!ASCII.test(token) || token === "--" || token === "-h" || token === "--help")
      return undefined;
    const cut = token.indexOf("=");
    const name = cut < 0 ? token : token.slice(0, cut);
    const action = REVIEW_FLAGS.get(name);
    if (action !== undefined) {
      seen.add(action.dest);
      const next = consumeKnown(action, argv, at, cut < 0 ? undefined : token.slice(cut + 1));
      if (next === undefined) return undefined;
      at = next;
      continue;
    }
    if (token.startsWith("-") && !token.startsWith("--")) return undefined;
    if (name.startsWith("--") && [...REVIEW_FLAGS.keys()].some((flag) => flag.startsWith(name)))
      return undefined;
    unknown.push(token);
  }
  if (unknown.length === 0) return undefined;
  if (
    REVIEW_ROUND_SPEC.actions.some((action) => action.required === true && !seen.has(action.dest))
  )
    return undefined;
  return formatUnknown(unknown);
}
