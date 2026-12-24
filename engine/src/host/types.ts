import type { YamlMap, YamlValue } from "../core/yaml.ts";
import type { StatePrefixes } from "../plan-catalog/states.ts";

export type HostInput = {
  cwd: string;
  assetsPath: string;
  env: Readonly<Record<string, string | undefined>>;
};

export type AssetsView = {
  /** Whether `followups` holds anything: a pause lists the ones that are due. */
  followups: boolean;
  board: {
    prefixes: StatePrefixes;
    folded: StatePrefixes;
    /** False only where `plans.warn_blocked_without_friction` is literally false. */
    unblocks: boolean;
    /** `board.thread_id_max_chars` as written; undefined when unset. */
    threadIdMax: YamlValue | undefined;
  };
  /** The parsed assets, for a consumer that checks more than this view models. */
  raw: YamlMap;
  repoKey(name: string): string;
  canonicalProvider(id: string): string;
};
