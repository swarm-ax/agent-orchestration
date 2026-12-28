// `LandingReport.passed` in orch_landing_report.py: an approved landing reminds that the repository
// has a retro due. The reminder is decided before any lock or write, from the ledger rows the gate
// already read, so what only Python reads defers in time; it is printed when the gate passes.
import type { YamlMap } from "../../core/entry.ts";
import { retroDue } from "../retro/advisory.ts";
import { stateFrom } from "../retro/start-state.ts";
import type { Entry } from "../review/ledger-read.ts";
import { wrapDefer } from "../review/node-round-helpers.ts";
import { formatReminders, projectLanding } from "./compositor-report.ts";
import * as ld from "./entry.ts";
import type { PyJson } from "./forge/py-json.ts";

type Emit = (line: string) => void;
type Policy = {
  readonly assets: YamlMap;
  readonly parsed: ld.JsonObject;
  readonly lp: ld.LandingPolicy;
};

/** The checked policy's `Retro` options; the reminder reads only plain values. */
function retroOptions(parsed: ld.JsonObject): ReadonlyMap<string, PyJson> {
  const options = new Map<string, PyJson>();
  const raw = parsed["Retro"];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return options;
  for (const [name, value] of Object.entries(raw))
    if (typeof value === "boolean" || typeof value === "string" || typeof value === "number")
      options.set(name, value);
  return options;
}

/** The reminder this landing prints if it passes; `text` is the assets file as read. */
export function planRetro(
  a: ld.LandArgs,
  policy: Policy,
  text: string,
  entries: readonly Entry[],
): string | undefined {
  const { repo, aliases, now } = policy.lp;
  if (repo === null || repo === "") return undefined;
  const repoKey = (name: string): string => ld.aliasRepo(name, aliases) ?? name;
  const due = wrapDefer(() =>
    retroDue({
      repo,
      option: "advise_on_land",
      assets: { assets: policy.assets, text, repoKey },
      project: retroOptions(policy.parsed),
      now: now.getTime(),
      state: (routes) => stateFrom(entries, repo, routes),
    }),
  );
  if (due === undefined) return undefined;
  return `${due}; run ${ld.orchCommand(a, "retro-check", ["--repo", repo], ["assets", "ledger"])}`;
}

/** Prints the planned reminder the first time the gate passes. */
export function retroReminder(line: string | undefined): (out: Emit) => void {
  let told = line === undefined;
  return (out) => {
    if (told) return;
    told = true;
    formatReminders(projectLanding(0, null, true), [() => line], "advisory: ").forEach(out);
  };
}
