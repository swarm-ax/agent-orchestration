// The ref spellings that need no identity projection: a PR number, or a plain local label.
import { ledgerRefKey } from "../review/ledger-fields.ts";

type Str = string | null;
const FK = "-pull- -pulls- -pull-requests- -merge-requests- -issues-".split(" ");
const badCh = (c: number) => c <= 32 || c === 35 || c === 46 || c === 47 || c === 58 || c === 95;
export function prNum(v: unknown): Str {
  if (typeof v !== "string" || v.length >= 64) return null;
  const [l, s1] = [v.toLowerCase(), v.startsWith("#") ? 1 : 0];
  const t = v.slice(l.length > 3 && l.startsWith("pr") && "-_# ".includes(l.charAt(2)) ? 3 : s1);
  for (let i = 0; i < t.length; i += 1)
    if (t.charCodeAt(i) < 48 || t.charCodeAt(i) > 57) return null;
  let z = 0;
  while (z < t.length - 1 && t.charCodeAt(z) === 48) z += 1;
  return t.length === 0 ? null : t.slice(z);
}
export function isPlainRef(v: unknown): boolean {
  if (typeof v !== "string" || v === "" || v === "item" || ledgerRefKey(v) !== v) return false;
  for (let i = 0; i < v.length; i += 1) if (badCh(v.charCodeAt(i))) return false;
  const lo = `-${v.toLowerCase()}`;
  if (v.length >= 64 || lo.startsWith("-pr--")) return false;
  for (const k of FK) if (lo.includes(k)) return false;
  return true;
}
