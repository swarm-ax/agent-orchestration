import { flagStamp } from "../commands/ledger/clock.ts";
import { historyAssets, repoKey } from "../commands/ledger/history-assets.ts";
import { listHistory } from "../commands/ledger/history-views.ts";
import { boundedCount, parseFlags, plainRef, text, type Flags, type Spec } from "./argv.ts";
import { contextView } from "./history-context.ts";
import { gateView } from "./history-gates.ts";
import { modelView } from "./history-models.ts";
import { usageView } from "./history-usage.ts";
import { requireEmptySandbox } from "./sandbox.ts";
import {
  deferNow,
  guarded,
  handled,
  refuse,
  type LedgerCommandResult,
  type LedgerEnv,
} from "./types.ts";

const HISTORY: Spec = {
  command: "history",
  valued: {
    "--assets": null,
    "--ref": null,
    "--last": null,
    "--role": ["implementer", "reviewer", "orchestrator", "unknown"],
    "--since": null,
    "--repo": null,
    "--complexity": ["trivial", "standard", "hard", "frontier"],
    "--risk": ["low", "medium", "high"],
    "--now": null,
    "--by": null,
  },
  switches: (
    "--all --check --context --full --gates --hide-amounts --json --models " +
    "--quality-events --no-quality-events --usage"
  ).split(" "),
  required: [],
};

/** Without the caller's environment only a sandbox with nothing to read is decided. */
function sourceOf(env: LedgerEnv): ReturnType<typeof historyAssets> {
  if (env.env !== undefined) return historyAssets(env.cwd, env.assetsPath, env.env);
  const folder = requireEmptySandbox(env);
  return {
    folder,
    assets: new Map(),
    rotateAt: 0,
    followups: [],
    repoKey,
    snapshotRepo: (name) => name,
    checkTiers: (): void => deferNow("tiers need the environment"),
  };
}

function checkCombination(flags: Flags): void {
  if (flags.has("--all")) refuse("pass --models with --all or --json");
  if (flags.has("--check")) refuse("pass --calibration with --check");
  if (flags.has("--context") && flags.has("--gates")) deferNow("exclusive view flags");
  if (
    !flags.has("--context") &&
    (flags.has("--quality-events") || flags.has("--no-quality-events"))
  )
    refuse("use --quality-events or --no-quality-events with history --context");
  if (flags.has("--complexity") || flags.has("--risk"))
    refuse("use --complexity and --risk with history --compare");
}

/**
 * `orch.py history`: the default listing, `--gates` and `--context` over a single-file ledger, the
 * usage summaries, flag-combination refusals and read-only model events. Only probes the write lock
 * via `tryLockDb` when reporting already-recorded fast service-tier runs (never writes ledger rows).
 */
export function runHistory(argv: readonly string[], env: LedgerEnv): LedgerCommandResult {
  return guarded(() => {
    const flags = parseFlags(HISTORY, argv);
    const usage = flags.has("--usage");
    if (
      (!usage && flags.has("--by")) ||
      (usage && ["--context", "--gates", "--models"].some((flag) => flags.has(flag)))
    )
      deferNow("flag needs argparse");
    const ref = text(flags, "--ref");
    if (ref !== "" && !plainRef.test(ref)) deferNow("ref needs the cleaning rules");
    const count = text(flags, "--last");
    if (flags.has("--last") && !boundedCount(count)) deferNow("integer text");
    if (flags.has("--now")) flagStamp(text(flags, "--now"));
    if (flags.has("--models")) return modelView(flags, env);
    if (flags.has("--assets")) deferNow("flag needs argparse");
    // Python wraps every `--json` answer of this view in an envelope.
    if (flags.has("--json")) deferNow("JSON envelope");
    const source = sourceOf(env);
    checkCombination(flags);
    if (flags.has("--gates")) return gateView(flags, source);
    if (flags.has("--since") || flags.has("--repo"))
      refuse("use --since with history --gates or --compare, and --repo with --gates");
    if (usage) return usageView(flags, source.folder, source);
    if (flags.has("--context")) return contextView(flags, source, env);
    if (flags.has("--hide-amounts")) refuse("use --hide-amounts with history --usage or --context");
    const { code, lines } = listHistory(source, {
      want: ref,
      last: flags.has("--last") ? Number(count) : null,
      role: text(flags, "--role"),
      full: flags.has("--full"),
    });
    return handled(code, lines);
  });
}
