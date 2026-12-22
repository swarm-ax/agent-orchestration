// land-check's two CI entries: the `PreflightFacts.reportForgeCi` port on the core's live range, and
// the GitHub check rollup `_report_github_landing_ci` reads once per replay.
import { forgeRef } from "../forge-item.ts";
import type { ForgeItem } from "../forge-item.ts";
import type { ForgeRange } from "../ports.ts";
import type { Check } from "./checks.ts";
import { reportLandingForgeCi } from "./ci-cache.ts";
import type { CiPorts } from "./ci-cache.ts";
import { reportForgeCi } from "./ci-report.ts";
import { toPy } from "./landing-adapter.ts";
import type { PyJson, PyObject } from "./py-json.ts";

/** `_report_landing_forge_ci(core, prepared.state, gate.path)` on the range the adapter read. */
export function reportRangeCi(ports: CiPorts, ledger: string, state: ForgeRange): void {
  // The JSON of a range object decodes as a dict.
  reportLandingForgeCi(ports, ledger, toPy(state) as PyObject);
}

/** One GitHub rollup for an item's head: its checks, or null when GitHub could not say. */
export interface Rollup {
  readonly item: ForgeItem;
  readonly head: string;
  readonly checks: readonly Check[] | null;
}

/** `replay._github_check_rollup`: the replay's one rollup. */
export interface RollupCache {
  rollup?: Rollup;
}

/** `orch_landing.github_check_evidence(item, head, deadline=...)`. */
export type Evidence = (
  item: ForgeItem,
  head: string,
  deadline: number | undefined,
) => readonly [readonly Check[], string | null];

// `required` changes only the failures, which `_report_github_landing_ci` drops.
const pyCheck = (check: Check): PyJson =>
  new Map<string, PyJson>([
    ["name", check.name],
    ["status", check.status],
  ]);

/** `_report_github_landing_ci`: the checks for the range's `checks`, or undefined to keep them. A
 * replay reads GitHub once; a later call reuses that rollup only for the same item and head. */
export function reportGithubLandingCi(
  evidence: Evidence,
  cache: RollupCache,
  item: ForgeItem,
  head: string,
  deadline: number | undefined,
  emit: (line: string) => void,
): readonly Check[] | undefined {
  const cached = cache.rollup;
  if (cached !== undefined) {
    const same =
      cached.item.repo === item.repo && cached.item.itemId === item.itemId && cached.head === head;
    return same && cached.checks !== null ? cached.checks : undefined;
  }
  const [checks, why] = evidence(item, head, deadline);
  // Python's `if unavailable:`: an empty reason counts as available.
  const unavailable = why !== null && why !== "";
  cache.rollup = { item, head, checks: unavailable ? null : checks };
  if (unavailable) {
    emit(
      `advisory: GitHub CI for ${forgeRef(item)} at ${head} unavailable (${why}); check the PR's Checks tab for that head`,
    );
    return undefined;
  }
  const state = new Map<string, PyJson>([
    ["head", head],
    ["checks", checks.map(pyCheck)],
  ]);
  reportForgeCi(state, { landingAdvisory: true }, emit);
  return checks;
}
