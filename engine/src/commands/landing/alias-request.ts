import type { YamlMap } from "../../core/yaml.ts";
import type { Entry } from "../review/entry.ts";
import type { Corrected } from "../review/subject-corrections.ts";
import type { classifySubject } from "../review/subject-identity.ts";
import type { LandArgs } from "./command.ts";
import type { ForgeItem } from "./forge-item.ts";
import type { PlanContext } from "./plan-overlap.ts";
import type { LegacyOwner } from "./ports.ts";

export type Subject = ReturnType<typeof classifySubject>;

/** A direct land-check whose `--repo-name` (`project`) is not the checkout's name. */
export type AliasRequest = Readonly<
  Omit<PlanContext, "links" | "fresh"> & {
    a: LandArgs;
    /** The arguments to repeat in an action. */
    given: LandArgs;
    assets: YamlMap;
    /** Only `live` proves `links`: Python ignores the ones that a `--forge-state` file carries. */
    source: "live" | "saved" | "absent";
    raw: string;
    item: ForgeItem;
    project: string;
    /** The merge base of the review range, which can be older than the forge's `tip`. */
    base: string;
    head: string;
    /** Where Python reads the committed names from: the forge's base, or the remote tip it inferred. */
    baseTip: string | null;
    tip: { branch: string; sha: string } | null;
    links: readonly string[];
    owners: readonly LegacyOwner[];
    entries: readonly Entry[];
    corrected: Corrected;
  }
>;
