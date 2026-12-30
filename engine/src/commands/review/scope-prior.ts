// Which `scope --ref` labels the engine files itself, and what the ledger already holds for one.
import { relative } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { reviewsLockPath } from "../landing/forge/state-files.ts";
import { toplevel, type Where } from "../ledger/log-repo.ts";
import { LEDGER_LOCK } from "../ledger/store.ts";
import { deferOnUnsafeLock } from "../shared/lock-db.ts";
import { reviewEntries } from "./ledger-read.ts";
import * as h from "./node-round-helpers.ts";
import { hasOuterSpace, sameIdentity, type ResolvedScopeRef } from "./scope-ref.ts";

export { resolveScopeInput } from "./scope-ref.ts";

export type Receipt = Record<string, string> & {
  repo: string;
  ref: string;
  base: string;
  head: string;
  role: string;
  family: string;
};

/**
 * Python reads `a-pull-b` as a flattened forge URL, takes `item` for no ref at all, and skips
 * `@`, `?` and non-printable/non-ASCII witnesses, so a repeat does not find the first receipt.
 */
const UNPROVEN = pythonRegex(String.raw`pull|issue|merge_request|^item\Z|[@?]|[^\x20-\x7e]`, "i");
const isUnproven = (raw: string, ref: string): boolean =>
  UNPROVEN.test(ref) || UNPROVEN.test(raw) || hasOuterSpace(raw);
const TELEMETRY_EVENTS = new Set(["gate", "usage", "quota-sample"]);
const SKILL_COMPONENT = "skill:agent-orchestration";

const names = (name: unknown, raw: string, key: string): boolean =>
  h.isStr(name) && (name === raw || cleanRef(name) === key);

function isTelemetry(entry: ReadonlyMap<string, unknown>): boolean {
  const event = entry.get("event");
  return (
    (h.isStr(event) && TELEMETRY_EVENTS.has(event)) || entry.get("component") === SKILL_COMPONENT
  );
}

function isVerifiedForgeMap(id: unknown): id is ReadonlyMap<string, unknown> {
  return (
    id instanceof Map &&
    id.get("version") === 1 &&
    id.get("proof") instanceof Map &&
    h.isStr(id.get("authority")) &&
    h.isStr(id.get("repo_path")) &&
    h.isStr(id.get("item_id"))
  );
}

function mayCollide(
  entry: ReadonlyMap<string, unknown>,
  row: Receipt,
  raw: string,
  resolved: ResolvedScopeRef,
): boolean {
  const id = entry.get("ref_identity");
  const local: unknown = id instanceof Map ? id.get("local_id") : undefined;
  const label = entry.get("ref");
  if ([label, local].some((name) => names(name, raw, row.ref))) return true;
  if (!resolved.hasClaim) return isUnproven(raw, row.ref);
  // A local plan overlapping our range can trigger a `plan_refsw` hold for any claim ref.
  if (id instanceof Map && id.get("kind") === "local" && !id.has("external")) {
    const event = entry.get("event");
    return (
      entry.get("repo") === row.repo &&
      (event === "implementation" || event === "review-round") &&
      (h.isStr(entry.get("base")) || h.isStr(entry.get("head")))
    );
  }
  // A distinct verified forge item with a different item_id shares no identity witness.
  if (
    resolved.verified &&
    isVerifiedForgeMap(id) &&
    id.get("item_id") !== resolved.itemId &&
    !entry.has("ref_shadow")
  ) {
    return false;
  }
  // Any other claim/unverified/legacy row sharing item_id, or any missing identity, defers.
  if (id instanceof Map && h.isStr(id.get("item_id")) && resolved.itemId !== "") {
    return id.get("item_id") === resolved.itemId || entry.has("ref_shadow");
  }
  return true;
}

/**
 * `raw` is the spelling as typed. Another label that names it, cleans to the same key, or may
 * interact with Python's claim/plan admission rules is left to Python.
 */
export function prior(
  path: string,
  row: Receipt,
  raw: string,
  resolved: ResolvedScopeRef,
): "identity" | "multiple" | "conflict" | "repeat" | "new" {
  let seen = false;
  let conflict = false;
  for (const [, entry] of reviewEntries(path, { strict: true, validate: true })) {
    if (isTelemetry(entry)) continue;
    const id = entry.get("ref_identity");
    const label = entry.get("ref");
    if (label !== row.ref) {
      if (mayCollide(entry, row, raw, resolved)) return "identity";
      continue;
    }
    if (
      entry.get("repo") !== row.repo ||
      !sameIdentity(id, resolved.identity) ||
      !resolved.verified ||
      isUnproven(raw, row.ref) ||
      entry.has("ref_shadow")
    )
      return "identity";
    if (
      entry.get("event") !== "implementation" ||
      entry.get("base") !== row.base ||
      entry.get("head") !== row.head
    )
      continue;
    if (seen) return "multiple";
    seen = true;
    conflict = Object.entries(row).some(([key, value]) => entry.get(key) !== value);
  }
  return conflict ? "conflict" : seen ? "repeat" : "new";
}

/** A receipt inside the checkout would change the diff Python takes after writing it. */
export function newLabelDefer(real: string, where: Where): string | undefined {
  const top = toplevel(where);
  if (top === undefined || !relative(top, real).startsWith("../"))
    return "scope ledger inside checkout";
  return undefined;
}

/** Check both lock databases before creating directories or opening either lock. */
export function checkLocks(real: string): void {
  deferOnUnsafeLock(reviewsLockPath(real));
  deferOnUnsafeLock(real + LEDGER_LOCK);
}
