import { helpText } from "../commands/shared/help.ts";
import { reviewRangeFlags, text, usageError, type Flags } from "./argv.ts";
import {
  assetsPresent,
  plainAssets,
  requirePlainPolicy,
  requireReadablePolicy,
  UnreadableRepositoryPolicy,
} from "./assets-shape.ts";
import {
  admitDiscovery,
  withAssetsFlag,
  trackedForm,
  specialImplementer,
  badPairs,
  badPairsNote,
  checkedDiscoveryPairs,
  commitSelectDiscovery,
  offeredPairs,
  parseRung,
  offerReader,
  ownerOutput,
  eligiblePairs,
  requireEmptySandbox,
  selectJournal,
  selectContext,
  stageSelectDiscovery,
  type CrossFamilyC6Context,
  type SelectInputs,
  parseRubric,
  RUBRIC_REFUSAL,
} from "./inputs.ts";
import { requireRefusalHost } from "./real-host.ts";
import { selectReviewer, type ReviewerCall } from "./reviewer-select.ts";
import { selectImplementer } from "./select-implementer.ts";
import {
  ITEM,
  SELECT,
  parseSelectOptions,
  requireFullQuery,
  selectEnvironment,
  selectAvailable,
  selectOverrideRefusal,
  trackedOverride,
  uiIgnored,
} from "./select-options.ts";
import {
  action,
  deferNow,
  finish,
  guarded,
  handled,
  withLockBudget,
  type SelectContext,
  type RoutingEnv,
  type RoutingResult,
} from "./types.ts";
import {
  directStaleNote,
  selectQuery,
  selectLadder,
  selectOrchestratorRef,
  selectRanked,
  SELF_REF,
} from "./untracked.ts";

export const NO_OFFERS = action("discover a model in a pool exposed by this harness and rerun");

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
function itemCall(
  flags: Flags,
  { pairs, discovery, inputs, range, context, excluded, paths: resolvedPaths }: Offers,
): ReviewerCall | undefined {
  const role = text(flags, "--role");
  const ref = text(flags, "--ref");
  const override = trackedOverride(flags);
  const call = {
    range,
    explicit: role !== "",
    role,
    excluded,
    plan: flags.has("--plan") ? text(flags, "--plan") : undefined,
    available: pairs,
    context: {
      ...context,
      actionAssets: text(flags, "--assets") || undefined,
      actionCatalog: text(flags, "--catalog") || undefined,
    },
    discovery,
    inputs: inputs ?? deferNow("missing select inputs"),
    implementer: text(flags, "--implementer"),
    complexity: text(flags, "--complexity"),
    risk: text(flags, "--risk"),
    ref,
    repo: text(flags, "--repo"),
    repoDir: text(flags, "--repo-dir"),
    runId: flags.has("--run-id")
      ? text(flags, "--run-id")
      : override !== undefined
        ? "auto"
        : undefined,
    paths: resolvedPaths,
    ...(flags.has("--surface-rule") ? { surfaceRule: text(flags, "--surface-rule") } : {}),
    ...(override === undefined ? {} : { override }),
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
  owner: import("./owner-result.ts").OwnerOutput,
): RoutingResult {
  if (!resolved.pairs.length && resolved.discovery.length)
    deferNow("all excluded item may write a gate");
  const call = itemCall(flags, resolved);
  if (call === undefined || !assetsPresent(env) || env.repoRoot === "")
    return deferNow(`${name} needs Python`);
  const refresh = (): { call: ReviewerCall } | { done: RoutingResult } => {
    const next = resolveSelectOffers(flags, request, env);
    if ("held" in next) {
      resolved.context.note = "";
      if (next.missingCache && !flags.has("--available") && env.env.AO_OFFLINE !== "1")
        return { done: deferNow("item selection needs discovery refresh") };
      return { done: next.held };
    }
    resolved.context = next.context;
    const nextCall = itemCall(flags, next);
    if (nextCall === undefined || !assetsPresent(env) || env.repoRoot === "")
      return { done: deferNow(`${name} needs Python`) };
    return { call: next.c6 !== undefined ? { ...nextCall, c6: next.c6 } : nextCall };
  };
  // guarded handles CommandDeferral (including reviewer Defer) around the whole selection.
  const initial = resolved.c6 !== undefined ? { ...call, c6: resolved.c6 } : call;
  return selectReviewer(initial, env, owner, refresh);
}

type SelectRequest = {
  available: string | undefined;
  argv: readonly string[];
  excluded: readonly string[];
  paths: string[];
};

type Offers = {
  excluded: readonly string[];
  paths: string[];
  range: ReviewerCall["range"];
  pairs: string[];
  discovery: string[];
  inputs: SelectInputs | undefined;
  context: SelectContext;
  c6?: CrossFamilyC6Context | undefined;
};

/** Untracked calls read `--paths` too: the policy's Review-skip rules apply to every reviewer. */
function offerInputs(flags: Flags, { paths }: SelectRequest, env: RoutingEnv) {
  if (paths.length > 0) return selectJournal(env.repoRoot || env.cwd);
  return ITEM.some((name) => flags.has(name)) ? selectJournal() : undefined;
}

function resolveSelectOffers(
  flags: Flags,
  request: SelectRequest,
  env: RoutingEnv,
  stagedCache?: Parameters<typeof admitDiscovery>[0]["stagedCache"],
): { held: RoutingResult; missingCache: boolean } | Offers {
  const inputs = offerInputs(flags, request, env);
  const available = request.available;
  const explicit = available !== undefined;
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
      held: {
        kind: "handled",
        exitCode: 1,
        stdout: withAssetsFlag(admitted.stdout, text(flags, "--assets") || undefined),
        stderr: admitted.stderr,
      },
      missingCache: admitted.event === "hold_missing_cache",
    };
  if (!explicit && (admitted.kind !== "admitted" || admitted.pairs === undefined))
    usageError(
      SELECT,
      "the following arguments are required: --available (or --override P:M@E --reason TEXT)",
      request.argv,
    );
  const range = reviewRangeFlags(flags);
  const source = { capabilities: false };
  const discovery = explicit
    ? offeredPairs(available, env, "select", offerReader(inputs), source)
    : admitted.kind === "admitted" && admitted.pairs !== undefined
      ? checkedDiscoveryPairs(admitted.pairs)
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
    excluded: request.excluded,
    paths: request.paths,
    range,
    discovery,
    inputs,
    context: selectContext(admitted, source.capabilities, env.env),
    c6,
  };
}

function selectWithOffers(
  flags: Flags,
  request: SelectRequest,
  resolved: Offers,
  env: RoutingEnv,
  onInputRefusal?: () => void,
): RoutingResult {
  const owner = ownerOutput(flags, () => resolved.context.actionHarness);
  const res = guarded(
    () => evaluateSelection(flags, request, resolved, env, owner),
    request.argv,
    onInputRefusal,
  );
  // A retry may have replaced the context. Never print a note on defer.
  const { note } = resolved.context;
  if ((note === "" && !owner.note) || res.kind !== "handled") return res;
  return {
    kind: "handled",
    exitCode: res.exitCode,
    stdout: owner.note + res.stdout,
    stderr: note + res.stderr,
  };
}

function implementerForm(
  flags: Flags,
  resolved: Offers,
  env: RoutingEnv,
  owner: import("./owner-result.ts").OwnerOutput,
): RoutingResult {
  const { pairs } = resolved;
  const excluded = ["--phase", "--current", "--rubric", "--repo", "--repo-dir", "--run-id"];
  if (excluded.some((key) => flags.has(key)) || flags.has("--ref") !== flags.has("--plan"))
    deferNow("tracked or phased selection");
  if (badPairs(pairs).length) deferNow("malformed implementer offers");
  requirePlainPolicy(env.repoRoot || env.cwd);
  return selectImplementer(flags, pairs, env, resolved.context.harness, owner);
}

/**
 * `orch.py select`: argparse and argument-validation outcomes without an assets.yaml, and the
 * implementer, reviewer or orchestrator ranking over the shared select host, and the reviewer
 * call of an item with its cap hold and record. Every other stop or question defers to Python.
 */
export function runSelect(argv: readonly string[], host: RoutingEnv): RoutingResult {
  try {
    return withLockBudget(host, (env) => routeSelect(argv, env));
  } catch (error) {
    if (!(error instanceof UnreadableRepositoryPolicy)) throw error;
    return handled(1, [
      "error: repository policy cannot be read",
      action("repair the repository policy files and rerun select"),
    ]);
  }
}

function routeSelect(argv: readonly string[], host: RoutingEnv): RoutingResult {
  return guarded(() => {
    const last = argv.at(-1);
    const wantsHelp = (last === "--help" || last === "-h") && !argv.includes("--");
    const parsed = parseSelectOptions(argv, wantsHelp);
    const { flags, excluded, paths } = parsed;
    const help = wantsHelp ? helpText("select", [last], host.env) : undefined;
    if (help !== undefined) return { kind: "handled", exitCode: 0, stdout: help, stderr: "" };
    if (wantsHelp) deferNow("flag needs argparse");
    const env = selectEnvironment(parsed, host);
    if (flags.has("--override") || flags.has("--reason")) {
      const refused = selectOverrideRefusal(flags, env);
      if (refused !== undefined) return refused;
    }
    const request = { argv, excluded, paths, available: selectAvailable(flags) };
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
    const outcome = { inputRefused: false };
    const result = selectWithOffers(flags, request, refreshed, env, () => {
      outcome.inputRefused = true;
    });
    if (result.kind === "defer" || outcome.inputRefused) return result;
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

/** Tracked item calls with `--surface-rule` (and ignored reviewer `--prefer-family`) route to `selectItem`. */
function trackedSurfaceItem(flags: Flags): boolean {
  if (!flags.has("--surface-rule") || flags.has("--override")) return false;
  if (["--plan", "--phase", "--current", "--repo", "--repo-dir"].some((name) => flags.has(name)))
    return false;
  if (!flags.has("--ref") || !flags.has("--run-id") || !flags.has("--rubric")) return false;
  const reviewer =
    ["", "reviewer"].includes(text(flags, "--role")) && text(flags, "--implementer") !== "";
  return !flags.has("--prefer-family") || reviewer;
}

function evaluateSelection(
  flags: Flags,
  request: SelectRequest,
  resolved: Offers,
  env: RoutingEnv,
  owner: import("./owner-result.ts").OwnerOutput,
): RoutingResult {
  if (text(flags, "--role") === "orchestrator" && SELF_REF.test(text(flags, "--ref"))) {
    const selfOffers = (offers: Offers) => ({
      pairs: offers.pairs,
      inputs: offers.inputs ?? deferNow("missing select inputs"),
      harness: offers.context.harness,
    });
    return selectOrchestratorRef(flags, selfOffers(resolved), env, owner, () => {
      const next = resolveSelectOffers(flags, request, env);
      if ("held" in next) finish(next.held);
      resolved.context = next.context;
      return selfOffers(next);
    });
  }
  const query = selectQuery(
    flags,
    {
      pairs: resolved.pairs,
      context: resolved.context,
      inputs: resolved.inputs,
      paths: resolved.paths,
    },
    env,
    owner,
  );
  if (query !== undefined) return query;
  if (!flags.has("--override") && specialImplementer(flags) && !trackedSurfaceItem(flags))
    return implementerForm(flags, resolved, env, owner);
  // Only the implementer ranking reads `--ui`.
  if (flags.has("--ui") && !uiIgnored(flags)) deferNow("--ui needs Python");
  const item = itemFlag(flags, env);
  if (item !== undefined) return selectItem(item, flags, request, resolved, env, owner);
  return evaluateUntracked(flags, resolved, env);
}

function deferUnreadablePolicy(env: RoutingEnv): void {
  try {
    requireReadablePolicy(env.repoRoot || env.cwd);
  } catch {
    deferNow("repository policy cannot be read");
  }
}

function evaluateUntracked(flags: Flags, resolved: Offers, env: RoutingEnv): RoutingResult {
  const { pairs } = resolved;
  // Python loads a plan and reads a review target before it reads the rubric.
  if (
    flags.has("--rubric") &&
    ["--plan", "--base", "--head", "--final-review"].some((name) => flags.has(name))
  )
    deferNow("a rubric needs Python");
  // How far Python gets decides what it says about an unreadable policy.
  if (flags.has("--rubric") || flags.has("--ui")) deferUnreadablePolicy(env);
  // With an assets.yaml Python validates it and the host around it before any of these.
  const present = assetsPresent(env);
  const full = flags.has("--full");
  if (!present) {
    requireEmptySandbox(env);
    // Without git, Python too reads the policy of the working directory.
    requireReadablePolicy(env.repoRoot || env.cwd);
  }
  const decided = (rc: number, ...lines: string[]): RoutingResult => {
    if (present) requireRefusalHost(env, resolved.discovery, { select: true, approvals: true });
    return handled(rc, lines);
  };
  const stop = (rc: number, line: string, next: string) => decided(rc, line, action(next));
  // Python refuses an empty offer list before it reads the rubric.
  if (!resolved.discovery.length) return decided(2, NO_OFFERS);
  // It reads the rubric before it ranks; with no item a good one changes nothing.
  if (flags.has("--rubric") && parseRubric(text(flags, "--rubric")) === undefined)
    return decided(1, action(RUBRIC_REFUSAL));
  // Python includes a defaults detail line with --full when assets are absent.
  if (full && !present) deferNow("flag needs argparse");
  if (!pairs.length) {
    const stale = present ? directStaleNote(plainAssets(env), env) : undefined;
    return decided(
      2,
      ...(stale === undefined ? [] : [stale]),
      action(
        "all candidates refused this item; report to the owner with each refusal's provider and excerpt",
      ),
    );
  }
  const bad = badPairs(pairs);
  if (bad.length > 0)
    return stop(
      1,
      "note: --available entries are not provider:model: " +
        (full ? bad.join(", ") : badPairsNote(bad)),
      "fix --available (comma-separated <provider>:<model-id> pairs as discovery lists them) and rerun select; dispatch only the model its action line names",
    );
  const role = text(flags, "--role");
  const implementer = text(flags, "--implementer");
  const effective = role || (implementer !== "" ? "reviewer" : "implementer");
  const refused = roleRefusal(flags, effective);
  if (refused !== undefined) return stop(1, ...refused);
  return rankSelection(flags, resolved, env, present, effective);
}

function rankSelection(
  flags: Flags,
  { pairs, discovery, context: given }: Offers,
  env: RoutingEnv,
  present: boolean,
  effective: string,
): RoutingResult {
  const role = text(flags, "--role");
  const implementer = text(flags, "--implementer");
  const context = { ...given, actionAssets: text(flags, "--assets") || undefined };
  const phased = flags.has("--phase") || flags.has("--current");
  const full = flags.has("--full");
  if (full) requireFullQuery(flags, env);
  const failOnLow = flags.has("--fail-on-low");
  // High-risk reviewer fallback depends on the requested below-tier policy.
  if (flags.has("--below-tier") && text(flags, "--risk") === "high" && role !== "orchestrator")
    deferNow("flag needs argparse");
  if (role === "orchestrator") {
    const current = phased ? parseRung(text(flags, "--current")) : undefined;
    if (phased && (!present || !flags.has("--phase") || current === undefined))
      return deferNow("ranking needs assets alone");
    return selectLadder(
      {
        coordination: text(flags, "--coordination"),
        fastTierComplexity: text(flags, "--complexity"),
        risk: text(flags, "--risk"),
        ignored: ["--complexity", "--risk", "--ui", "--fallback", "--below-tier"].filter((name) =>
          name === "--ui" ? flags.has(name) : text(flags, name) !== "",
        ),
        pairs,
        current,
      },
      env,
      context,
      failOnLow,
    );
  }
  if (phased || flags.has("--coordination")) return deferNow("ranking needs assets alone");
  return selectRanked(
    {
      role: effective,
      explicit: role !== "",
      implementer,
      complexity: text(flags, "--complexity"),
      risk: text(flags, "--risk"),
      pairs,
      discovery,
    },
    env,
    context,
    failOnLow,
    full,
  );
}
