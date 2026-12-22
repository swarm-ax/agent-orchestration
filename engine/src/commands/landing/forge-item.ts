// `orch_forge.ForgeItem`: a canonical forge item `HOST/REPO-PATH#ITEM`.
import { pythonRegex } from "../../parity/regex.ts";

const PART = String.raw`[A-Za-z0-9_.~-]+`;
const REPO = String.raw`[a-z0-9][a-z0-9.-]*(?::[0-9]+)?/${PART}(?:/${PART})*`;
// Group 1 is the repository and group 2 the item, as `(?P<repo>...)#(?P<item>...)` in Python.
const ITEM = pythonRegex(String.raw`^(${REPO})#([A-Za-z0-9][A-Za-z0-9_.:-]*)\Z`);

export type ForgeItem = { readonly repo: string; readonly itemId: string };

/** `ForgeItem.parse`. */
export function parseForgeItem(ref: string): ForgeItem | undefined {
  const match = ITEM.exec(ref);
  return match ? { repo: match[1] ?? "", itemId: match[2] ?? "" } : undefined;
}

export const forgeRef = (item: ForgeItem): string => `${item.repo}#${item.itemId}`;
