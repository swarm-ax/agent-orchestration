import type { StatePrefixes } from "../plan-catalog/states.ts";

export type HostInput = {
  cwd: string;
  assetsPath: string;
  env: Readonly<Record<string, string | undefined>>;
};

export type AssetsView = {
  board: { prefixes: StatePrefixes; folded: StatePrefixes };
  repoKey(name: string): string;
  canonicalProvider(id: string): string;
};
