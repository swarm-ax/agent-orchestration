// `retro_advisory` in orch_retro.py: the reminder an approved landing and a done plan row share, that
// the friction rows of a repository make a retro due. What only Python reads defers.
import { preference } from "../../core/entry.ts";
import type { PyJson } from "../landing/forge/py-json.ts";
import type { LogAssets } from "../ledger/log-assets.ts";
import { configWith } from "./start-config.ts";
import { dueRows, gapStart, liveStart, routesOf, type State } from "./start-state.ts";

const SEVERITIES = ["P0", "P1", "P2", "P3"];

export type AdvisoryInput = {
  repo: string;
  /** The `retro` option that turns this caller's reminder off. */
  option: "advise_on_land" | "advise_on_item_done";
  assets: Pick<LogAssets, "assets" | "text" | "repoKey">;
  /** The repository policy's `Retro` options, which override the preferences. */
  project: ReadonlyMap<string, PyJson>;
  now: number;
  /** Reads the ledger's retro state; not called when the reminder is off. */
  state: (routes: ReadonlyMap<string, string>) => State;
};

/** The reminder up to its command, or `undefined` when Python prints none. */
export function retroDue(input: AdvisoryInput): string | undefined {
  const { repo, option, assets, project, now } = input;
  const own = project.get(option);
  const set = preference(assets.assets, `retro.${option}`);
  const enabled = typeof own === "boolean" ? own : typeof set === "boolean" ? set : true;
  // First: an option only Python reads defers even while the reminder is off.
  const config = configWith(assets, () => project);
  if (!enabled) return undefined;
  const state = input.state(routesOf(assets));
  if (liveStart(state, now) !== undefined) return undefined;
  const due = dueRows(state, now, config, new Set());
  if (due === undefined || gapStart(state, due, now, config.gap) !== undefined) return undefined;
  const counts: string[] = [];
  for (const level of SEVERITIES) {
    const found = due.rows.filter((row) => row.severity === level).length;
    if (found > 0) counts.push(`${found} ${level}`);
  }
  const tail = counts.length > 0 ? `, ${counts.join(", ")}` : "";
  const name = Array.from(repo);
  const shown = name.length <= 80 ? repo : `${name.slice(0, 79).join("")}…`;
  return `retro due for ${shown} (${due.rows.length} new friction row(s)${tail})`;
}
