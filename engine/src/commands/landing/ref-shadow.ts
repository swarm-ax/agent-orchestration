import type { Entry } from "../review/ledger-read.ts";
import { capRefKey } from "../review/review-rows.ts";
import type { LandingPolicy } from "./entry.ts";
import { parseForgeItem, policyKey } from "./forge-item.ts";
import { legacyPrUrlKey } from "./forge/ref-key.ts";

type Emit = (line: string) => void;
type Mark = { reader: string; current: string; shadow: string };
// Mirrors change_input for synchronous landing calls. Restore the enclosing
// comparison on every exit, including a nested pre-lock probe or a Defer.
let differences: Mark[] | undefined;
// Python names the supplied claim, which a review-only forge ref flattens in the policy.
let claimed: string | undefined;
export function withRefShadow<T>(work: () => T): T {
  const [prior, priorClaim] = [differences, claimed];
  differences = [];
  try {
    return work();
  } finally {
    [differences, claimed] = [prior, priorClaim];
  }
}

export function nameClaim(ref: string | undefined): string | undefined {
  return (claimed = ref);
}

export function refShadow(): readonly Mark[] {
  return differences ?? [];
}

export function observe(
  out: Emit,
  ref: string,
  reader: string,
  current: string,
  shadow: string,
): void {
  const marks = differences;
  if (
    current === shadow ||
    marks?.some((m) => m.reader === reader && m.current === current && m.shadow === shadow) === true
  )
    return;
  if ((marks?.length ?? 0) === 0) {
    const shown = ref.length > 160 ? ref.slice(0, 159) + "…" : ref;
    out(`advisory: ${shown} (${reader}) current=${current} shadow=${shadow}`);
  }
  marks?.push({ reader, current, shadow });
}

// A mapped pull URL identifies the item on a forge with shared issue and PR numbers.
// Fully qualified references in other repositories are distinct in both projections.
export function observeClaim(out: Emit, p: LandingPolicy, raw: Entry[1], reader: string): void {
  const ref = raw.get("ref");
  if (
    typeof ref !== "string" ||
    raw.has("ref_identity") ||
    raw.get("component") === "skill:agent-orchestration"
  )
    return;
  const number = p.ref.split("#")[1];
  if (number === undefined || number === "") return;
  const mapped = p.legacyItem?.ref === ref;
  if (mapped && ref.includes("://")) {
    const item = parseForgeItem(p.ref);
    if (item && legacyPrUrlKey(ref) === policyKey(item))
      observe(
        out,
        p.ref,
        reader,
        "distinct",
        item.repo.startsWith("github.com/") ? "same" : "unresolved",
      );
    return;
  }
  if (ref !== "PR-" + number && !(ref.endsWith("#" + number) && (mapped || !ref.includes("/"))))
    return;
  const same = mapped && reader === "cap" && capRefKey(ref) === capRefKey(p.ref);
  observe(out, claimed ?? p.ref, reader, same ? "same" : "distinct", "unresolved");
}
