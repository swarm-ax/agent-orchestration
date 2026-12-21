import { pythonRegex } from "../parity/regex.ts";
import { parseFlags, text, type Spec } from "./argv.ts";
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
    "--ref": null,
    "--last": null,
    "--role": ["implementer", "reviewer", "orchestrator", "unknown"],
    "--since": null,
    "--repo": null,
    "--complexity": ["trivial", "standard", "hard", "frontier"],
    "--risk": ["low", "medium", "high"],
  },
  switches: ["--all", "--check", "--hide-amounts", "--quality-events", "--no-quality-events"],
  required: [],
};

/** A ref `_clean_ref` returns unchanged: no path prefix, no stripped or replaced characters. */
export const plainRef = pythonRegex(
  String.raw`^[A-Za-z0-9._#:](?:[A-Za-z0-9._#:-]{0,62}[A-Za-z0-9._#:])?\Z`,
);
const digits = pythonRegex(String.raw`^[0-9]+\Z`);

/**
 * `orch.py history` in a sandbox without assets, plans or ledger: the flag-combination refusals
 * and the empty listing. Views that read data (usage, models, gates, compare, ...) defer.
 */
export function runHistory(argv: readonly string[], env: LedgerEnv): LedgerCommandResult {
  return guarded(() => {
    const flags = parseFlags(HISTORY, argv);
    const ref = text(flags, "--ref");
    if (ref !== "" && !plainRef.test(ref)) deferNow("ref needs the cleaning rules");
    if (flags.has("--last") && !digits.test(text(flags, "--last"))) deferNow("integer text");
    requireEmptySandbox(env);
    if (flags.has("--all")) refuse("pass --models with --all or --json");
    if (flags.has("--check")) refuse("pass --calibration with --check");
    if (flags.has("--quality-events") || flags.has("--no-quality-events"))
      refuse("use --quality-events or --no-quality-events with history --context");
    if (flags.has("--complexity") || flags.has("--risk"))
      refuse("use --complexity and --risk with history --compare");
    if (flags.has("--since") || flags.has("--repo"))
      refuse("use --since with history --gates or --compare, and --repo with --gates");
    if (flags.has("--hide-amounts")) refuse("use --hide-amounts with history --usage or --context");
    if (ref !== "")
      return handled(1, [
        `error: no ledger entry or follow-up for ref ${ref}`,
        "error: 1 problem(s); action: rerun history without --ref to list the refs",
      ]);
    return handled(0, ["ok: 0 ref(s); 0 pending follow-up(s)"]);
  });
}
