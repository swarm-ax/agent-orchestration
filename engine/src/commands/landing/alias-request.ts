import type { YamlMap } from "../../core/yaml.ts";
import type { Entry, Git } from "../review/entry.ts";
import type { classifySubject } from "../review/subject-identity.ts";
import type { LandArgs } from "./command.ts";
import type { ForgeItem } from "./forge-item.ts";
import type { Aliases } from "./identity.ts";
import type { LegacyOwner } from "./ports.ts";

export type Subject = ReturnType<typeof classifySubject>;

/** A direct land-check whose `--repo-name` is not the checkout's name. */
export type AliasRequest = {
  /** The arguments of the decision, with the range that preflight inferred. */
  readonly a: LandArgs;
  /** The arguments to repeat in an action. */
  readonly given: LandArgs;
  readonly assets: YamlMap;
  /** Only `live` proves `links`: Python ignores the ones that a `--forge-state` file carries. */
  readonly source: "live" | "saved" | "absent";
  readonly raw: string;
  readonly item: ForgeItem;
  /** The canonical name of `--repo-name`. */
  readonly project: string;
  /** The review range: `base` is the merge base, which can be older than the tip of the base branch. */
  readonly base: string;
  readonly head: string;
  /** The base branch that the forge names. */
  readonly tip: { readonly branch: string; readonly sha: string } | null;
  readonly links: readonly string[];
  readonly owners: readonly LegacyOwner[];
  readonly aliases: Aliases;
  readonly git: Git;
  readonly repoDir: string;
  readonly ledger: string;
  readonly catalog: string;
  readonly entries: readonly Entry[];
};
