import type { StatePrefixes } from "../plan-catalog/states.ts";

/** What the host facets read. They have no write API. */
export type HostInput = {
  cwd: string;
  assetsPath: string;
  env: Readonly<Record<string, string | undefined>>;
};

export type AssetsView = {
  board: { prefixes: StatePrefixes; folded: StatePrefixes };
  /** `_repo_key` and the closure of `preferences.ledger.repo_aliases`. */
  repoKey(name: string): string;
  /** `HarnessAssets.canonical_provider`; an alias the oracle would reject defers. */
  canonicalProvider(id: string): string;
};
