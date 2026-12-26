import { helpText } from "../commands/shared/help.ts";
import { parseFlags, text, usageError, type Flags, type Spec } from "./argv.ts";
import {
  assetsPresent,
  plainAssets,
  requirePlainPolicy,
  requireReadablePolicy,
} from "./assets-shape.ts";
import {
  admitDiscovery,
  trackedForm,
  badPairs,
  badPairsNote,
  checkedDiscoveryPairs,
  commitSelectDiscovery,
  offeredPairs,
  requireEmptySandbox,
  selectJournal,
  stageSelectDiscovery,
  type CrossFamilyC6Context,
  type SelectInputs,
} from "./inputs.ts";
import { selectLadder } from "./ladder.ts";
import { selectRanked } from "./rank.ts";
import { requireRefusalHost } from "./real-host.ts";
import { selectReviewer, type ReviewerCall } from "./reviewer-select.ts";
import { selectImplementer } from "./select-implementer.ts";
import {
  action,
  deferNow,
  guarded,
  handled,
  isFinished,
  type RoutingEnv,
  type RoutingResult,
} from "./types.ts";

const ROLES: readonly string[] = ["implementer", "reviewer", "orchestrator"];
export const NO_OFFERS = action("discover a model in a pool exposed by this harness and rerun");

const SELECT: Spec = {
  command: "select",
  usage: "usage: orch.py select [options] [--repo-dir DIR]",
  valued: {
    "--available": null,
    "--exclude-provider": null,
    "--plan": null,
    "--surface-rule": [
      "owner-steers",
      "other-repo",
      "stacked",
      "phases",
      "children",
      "hours",
      "bounded-work",
      "harness",
    ],
    "--prefer-family": null,
    "--role": ROLES,
    "--complexity": ["trivial", "standard", "hard", "frontier"],
    "--risk": ["low", "medium", "high"],
    "--coordination": "coordination",
    "--implementer": null,
    "--phase": ["plan", "review", "supervise"],
    "--current": null,
    "--rubric": null,
    "--ref": null,
    "--repo": null,
    "--repo-dir": null,
    "--run-id": null,
  },
  switches: ["--ui"],
  required: [],
};

/** Flags that require item history, checkout validation or receipts. */
const ITEM = ["--ref", "--repo", "--repo-dir", "--run-id"];

/** The role's own refusals, in `_eval_selection`'s order: the error line and the next step. */
function roleRefusal(flags: Flags, effective: string): [string, string] | undefined {
  const role = text(flags, "--role");
  const implementer = text(flags, "--implementer");
  if (role === "orchestrator") {
    if (implementer !== "")
      return [
        "error: --implementer cannot be used with --role orchestrator",
        "fix select arguments (drop --implementer for --role orchestrator) and rerun select",
      ];
    if (text(flags, "--coordination") === "")
      return [
        "error: --coordination 0|1|2 is required for --role orchestrator",
        "fix --coordination (0|1|2 required for --role orchestrator) and rerun select",
      ];
    return undefined;
  }
  if (role === "implementer" && implementer !== "")
    return [
      "error: --implementer cannot be used with --role implementer",
      "fix select arguments (use --role reviewer with --implementer, or drop --implementer) and rerun select",
    ];
  if (role === "reviewer" && implementer === "")
    return [
      "error: --implementer is required for --role reviewer",
      "fix --implementer (required for --role reviewer) and rerun select",
    ];
  if (text(flags, "--complexity") === "" || text(flags, "--risk") === "")
    return [
      `error: --complexity and --risk are required for --role ${effective}`,
      `fill --complexity and --risk from classify for --role ${effective}, then rerun select`,
    ];
  return undefined;
}

/** The flags of a tracked item call, when nothing in them is for Python to refuse or rank another way. */
function itemCall(flags: Flags, { pairs, discovery, inputs }: Offers): ReviewerCall | undefined {
  const role = text(flags, "--role");
  const ref = text(flags, "--ref");
  const call = {
    explicit: role !== "",
    available: pairs,
    discovery,
    inputs: inputs ?? deferNow("missing select inputs"),
    implementer: text(flags, "--implementer"),
    complexity: text(flags, "--complexity"),
    risk: text(flags, "--risk"),
    ref,
    repo: text(flags, "--repo"),
    repoDir: text(flags, "--repo-dir"),
    runId: flags.has("--run-id") ? text(flags, "--run-id") : undefined,
    rubric: flags.has("--rubric") ? text(flags, "--rubric") : undefined,
  };
  const reviews = (role === "" || role === "reviewer") && call.implementer !== "";
  const levelled = call.complexity !== "" && call.risk !== "";
  const otherRanking = ["--phase", "--current", "--coordination"].some((name) => flags.has(name));
  const offered = pairs.length > 0 && badPairs([...pairs]).length === 0;
  if (!levelled || !offered || otherRanking || ref.trim() === "") return;
  if (trackedForm(flags)) return { ...call, trackedImplementer: true };
  return reviews ? call : undefined;
}

/** A call that names an item or a receipt. */
function selectItem(
  name: string,
  flags: Flags,
  request: SelectRequest,
  resolved: Offers,
  env: RoutingEnv,
): RoutingResult {
  if (!resolved.pairs.length && resolved.discovery.length)
    deferNow("all excluded item may write a gate");
  const call = itemCall(flags, resolved);
  if (call === undefined || !assetsPresent(env) || env.repoRoot === "")
    return deferNow(`${name} needs Python`);
  let note = resolved.offlineNote;
  const refresh = (): { call: ReviewerCall } | { done: RoutingResult } => {
    const next = resolveSelectOffers(flags, request, env);
    if ("held" in next) {
      if (next.missingCache && !flags.has("--available") && env.env.AO_OFFLINE !== "1")
        return { done: deferNow("item selection needs discovery refresh") };
      return { done: next.held };
    }
    note = next.offlineNote;
    const nextCall = itemCall(flags, next);
    if (nextCall === undefined || !assetsPresent(env) || env.repoRoot === "")
      return { done: deferNow(`${name} needs Python`) };
    return { call: next.c6 !== undefined ? { ...nextCall, c6: next.c6 } : nextCall };
  };
  try {
    const initial = resolved.c6 !== undefined ? { ...call, c6: resolved.c6 } : call;
    return withOfflineNote(selectReviewer(initial, env, refresh), note);
  } catch (error) {
    if (isFinished(error)) throw error;
    // The plan and ledger readers end a call with another deferral than `guarded` catches.
    return deferNow(error instanceof Error ? error.message : "the call needs Python");
  }
}

const offerReader = (inputs: SelectInputs | undefined) =>
  inputs === undefined
    ? undefined
    : (file: string): Buffer | undefined => {
        const bytes = inputs.bytes(file);
        inputs.check();
        return bytes;
      };

type SelectRequest = { argv: readonly string[]; excluded: readonly string[] };

/** Python validates the whole discovery list and filters by exact dispatch spelling. */
function eligiblePairs(discovery: string[], excluded: readonly string[]): string[] {
  if (!excluded.length || badPairs(discovery).length) return discovery;
  const skipped = new Set(excluded);
  return discovery.filter((pair) => !skipped.has(pair.slice(0, pair.indexOf(":"))));
}

type Offers = {
  pairs: string[];
  discovery: string[];
  inputs: SelectInputs | undefined;
  offlineNote: string;
  c6?: CrossFamilyC6Context | undefined;
};

function resolveSelectOffers(
  flags: Flags,
  request: SelectRequest,
  env: RoutingEnv,
  stagedCache?: Parameters<typeof admitDiscovery>[0]["stagedCache"],
): { held: RoutingResult; missingCache: boolean } | Offers {
  const inputs = ITEM.some((name) => flags.has(name)) ? selectJournal() : undefined;
  const explicit = flags.has("--available");
  const admitted = admitDiscovery({
    read: inputs?.bytes,
    readInput: inputs?.bytes,
    readCache: explicit ? undefined : inputs?.bytes,
    command: "select",
    argv: request.argv,
    env: env.env,
    cwd: env.cwd,
    assetsFile: env.assetsPath,
    stagedCache,
  });
  inputs?.check();
  if (admitted.kind === "held")
    return {
      held: { kind: "handled", exitCode: 1, stdout: admitted.stdout, stderr: admitted.stderr },
      missingCache: admitted.event === "hold_missing_cache",
    };
  if (!explicit && (admitted.kind !== "admitted" || admitted.pairs === undefined))
    usageError(
      SELECT,
      "the following arguments are required: --available (or --override P:M@E --reason TEXT)",
    );
  const discovery = explicit
    ? offeredPairs(text(flags, "--available"), env, "select", offerReader(inputs), inputs)
    : admitted.kind === "admitted" && admitted.pairs !== undefined
      ? checkedDiscoveryPairs(admitted.pairs, inputs, admitted.harness)
      : [];
  const pairs = eligiblePairs(discovery, request.excluded);
  const c6 =
    explicit && admitted.kind === "admitted" && admitted.freshCache !== undefined
      ? {
          freshCache: admitted.freshCache,
          harness: admitted.harness,
          excludeProviders: admitted.excludeProviders ?? [],
        }
      : undefined;
  return {
    pairs,
    discovery,
    inputs,
    offlineNote: admitted.kind === "admitted" ? (admitted.offlineNote ?? "") : "",
    c6,
  };
}

function withOfflineNote(res: RoutingResult, note: string): RoutingResult {
  return note !== "" && res.kind === "handled" && res.exitCode === 0
    ? { kind: "handled", exitCode: res.exitCode, stdout: res.stdout, stderr: note + res.stderr }
    : res;
}

const IMPLEMENTER = ["--surface-rule", "--prefer-family", "--plan"];
function implementerForm(flags: Flags, pairs: readonly string[], env: RoutingEnv): RoutingResult {
  const excluded = ["--phase", "--current", "--rubric", "--repo", "--repo-dir", "--run-id"];
  if (excluded.some((key) => flags.has(key)) || flags.has("--ref") !== flags.has("--plan"))
    deferNow("tracked or phased selection");
  if (badPairs(pairs).length) deferNow("malformed implementer offers");
  requirePlainPolicy(env.repoRoot || env.cwd);
  return selectImplementer(flags, pairs, env);
}

/**
 * `orch.py select`: argparse and argument-validation outcomes without an assets.yaml, and the
 * implementer, reviewer or orchestrator ranking over one `rankingAssets` accepts, and the reviewer
 * call of an item with its cap hold and record. Every other stop or question defers to Python.
 */
export function runSelect(argv: readonly string[], env: RoutingEnv): RoutingResult {
  return guarded(() => {
    const help = helpText("select", argv, env.env);
    if (help !== undefined) return { kind: "handled", exitCode: 0, stdout: help, stderr: "" };
    const excluded: string[] = [];
    const flags = parseFlags(SELECT, argv, new Map([["--exclude-provider", excluded]]));
    const request = { argv, excluded };
    const resolved = resolveSelectOffers(flags, request, env);
    if (!("held" in resolved)) return selectWithOffers(flags, request, resolved, env);
    if (!resolved.missingCache || flags.has("--available") || env.env.AO_OFFLINE === "1")
      return resolved.held;
    const staged = stageSelectDiscovery(env);
    if (staged === undefined) return resolved.held;
    // Item selection can write a receipt. Let the bridge refresh before that transaction.
    if (ITEM.some((name) => flags.has(name))) deferNow("item selection needs discovery refresh");
    const refreshed = resolveSelectOffers(flags, request, env, staged);
    if ("held" in refreshed) return deferNow("captured discovery cannot be admitted");
    const result = selectWithOffers(flags, request, refreshed, env);
    if (result.kind === "defer") return result;
    if (!("held" in resolveSelectOffers(flags, request, env)))
      return deferNow("discovery was refreshed concurrently");
    commitSelectDiscovery(staged);
    return result;
  });
}

// Without a ref or run ID there is no cap, gate or receipt to scope to a repository.
function itemFlag(flags: Flags, env: RoutingEnv): string | undefined {
  const item = ITEM.find((name) => flags.has(name));
  if (item === undefined || flags.has("--ref") || flags.has("--run-id")) return item;
  if (env.repoRoot === "" || text(flags, "--role") === "orchestrator")
    deferNow(`${item} needs Python`);
  return undefined;
}

function selectWithOffers(
  flags: Flags,
  request: SelectRequest,
  resolved: Offers,
  env: RoutingEnv,
): RoutingResult {
  const { pairs, offlineNote } = resolved;
  const phased = ["--phase", "--current"].some((key) => flags.has(key));
  if (IMPLEMENTER.some((key) => flags.has(key)))
    return withOfflineNote(implementerForm(flags, pairs, env), offlineNote);
  if (flags.has("--ui")) deferNow("--ui needs Python");
  const item = itemFlag(flags, env);
  if (item !== undefined) return selectItem(item, flags, request, resolved, env);
  // Python reads the rubric before any of these, and refuses a bad one first.
  if (flags.has("--rubric")) deferNow("a rubric needs Python");
  // With an assets.yaml Python validates it and the host around it before any of these.
  const present = assetsPresent(env);
  if (!present) {
    requireEmptySandbox(env);
    // Python asks to repair an unreadable policy before it refuses, with or without assets.
    // Without git, Python too reads the policy of the working directory.
    requireReadablePolicy(env.repoRoot || env.cwd);
  }
  const decided = (rc: number, ...lines: string[]): RoutingResult => {
    if (present) requireRefusalHost(env, resolved.discovery, { select: true });
    return handled(rc, lines);
  };
  const stop = (rc: number, line: string, next: string) => decided(rc, line, action(next));
  if (!resolved.discovery.length) return decided(2, NO_OFFERS);
  if (!pairs.length) {
    if (present) plainAssets(env);
    return decided(
      2,
      action(
        "all candidates refused this item; report to the owner with each refusal's provider and excerpt",
      ),
    );
  }
  const bad = badPairs(pairs);
  if (bad.length > 0)
    return stop(
      1,
      "note: --available entries are not provider:model: " + badPairsNote(bad),
      "fix --available (comma-separated <provider>:<model-id> pairs as discovery lists them) and rerun select; dispatch only the model its action line names",
    );
  const role = text(flags, "--role");
  const implementer = text(flags, "--implementer");
  const effective = role || (implementer !== "" ? "reviewer" : "implementer");
  const refused = roleRefusal(flags, effective);
  if (refused !== undefined) return stop(1, ...refused);
  if (role === "orchestrator") {
    if (!present || phased) return deferNow("ranking needs assets alone");
    return withOfflineNote(
      selectLadder(
        {
          coordination: text(flags, "--coordination"),
          ignored: ["--complexity", "--risk"].filter((name) => text(flags, name) !== ""),
          pairs,
        },
        env,
      ),
      offlineNote,
    );
  }
  if (!present || phased || flags.has("--coordination"))
    return deferNow("ranking needs assets alone");
  return withOfflineNote(
    selectRanked(
      {
        role: effective,
        explicit: role !== "",
        implementer,
        complexity: text(flags, "--complexity"),
        risk: text(flags, "--risk"),
        pairs,
      },
      env,
    ),
    offlineNote,
  );
}
