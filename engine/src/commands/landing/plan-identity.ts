// Shared by admission and both reads of the exact transfer.
import { isAscii, isPrintable, pyStrip } from "../../commands-dispatch/pycompat.ts";
import { pythonRegex as rx } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { isTelemetry } from "../review/refs.ts";
import { Defer } from "../review/report-text.ts";
import { isPrintableText } from "./forge/forge-text.ts";
import { isDict, type PyObject } from "./forge/py-json.ts";
import { discover } from "./ledger-witnesses.ts";
import { isPlainRef } from "./plain-ref.ts";

const short = rx(String.raw`^(?:pr[-_ #]+|#)?[0-9]+\Z`, "i");
const flat = rx("^https?:-", "i");
export const claim = (ref: string): boolean =>
  ref.includes("#") || ref.includes("://") || flat.test(ref) || short.test(ref);
export const safe = (ref: string): boolean =>
  ref.length > 0 && ref.trim() === ref && isPrintable(ref);
export const local = (ref: string): boolean => isAscii(ref) && isPlainRef(ref) && !claim(ref);

type Identity = { kind: "local"; label: string } | { kind: "forge" } | { kind: "unknown" };

function forgeProof(id: PyObject, target: string): boolean {
  const proof = id.get("proof");
  const [repo, item] = target.split("#");
  return (
    id.size === 6 &&
    repo?.startsWith("github.com/") === true &&
    id.get("authority") === "github.com" &&
    id.get("repo_path") === repo.slice("github.com/".length) &&
    id.get("item_id") === item &&
    isDict(proof) &&
    proof.size === 1 &&
    proof.get("fetch") === repo
  );
}

export function identity(row: PyObject, target: string): Identity {
  const ref = row.get("ref");
  const id = row.get("ref_identity");
  const unknown: Identity = { kind: "unknown" };
  if (typeof ref !== "string" || ref.length >= 64) return unknown;
  if (id !== undefined && (!isDict(id) || id.get("version") !== 1)) return unknown;
  if (isDict(id) && id.get("kind") === "pr")
    return ref === target && forgeProof(id, target) ? { kind: "forge" } : unknown;
  const label: unknown = isDict(id) ? id.get("local_id") : ref;
  if (
    isDict(id) &&
    (id.size !== 4 || id.get("kind") !== "local" || id.get("namespace") !== row.get("repo"))
  )
    return unknown;
  return localLabel(label, ref) ? { kind: "local", label } : unknown;
}

function localLabel(label: unknown, ref: string): label is string {
  if (
    typeof label !== "string" ||
    !isPrintableText(label) ||
    !label ||
    pyStrip(label) !== label ||
    cleanRef(label) !== ref
  )
    return false;
  const observed = discover(label, {});
  return (
    observed.shape === "local" && observed.items.has(label) && discover(ref, {}).shape === "local"
  );
}

// A friction row can prove a repository move before any plan decision.
export function outsidePlan(row: PyObject, target: string): boolean {
  const event = row.get("event");
  if (isTelemetry(event)) return true;
  if (row.get("component") === "skill:agent-orchestration") return true;
  if (event !== "friction") return false;
  const ref = row.get("ref");
  if (
    !row.has("ref_identity") &&
    (ref === target || ref === undefined || ref === null || ref === "")
  )
    return true;
  const id = row.get("ref_identity");
  if (isDict(id) && id.get("kind") === "pr" && id.get("version") === 1) {
    const item = id.get("item_id");
    if (typeof item === "string" && rx(String.raw`^[1-9][0-9]*\Z`).test(item)) {
      const canonical = target.split("#")[0] + "#" + item;
      if (canonical.length < 64 && ref === cleanRef(canonical) && forgeProof(id, canonical))
        return true;
    }
  }
  if (identity(row, target).kind === "unknown") throw new Defer("plan transfer friction identity");
  return true;
}

const REPORT_FIELDS = new Set([
  "event",
  "repo",
  "ref",
  "ref_identity",
  "ts",
  "host_id",
  "idempotency_key",
  "skill_version",
  "_ledger_order",
]);
export function nonDeciding(row: PyObject): boolean {
  const ref = row.get("ref");
  const id = row.get("ref_identity");
  return (
    row.get("event") === "report" &&
    [...row.keys()].every((key) => REPORT_FIELDS.has(key)) &&
    typeof ref === "string" &&
    rx(String.raw`^[1-9][0-9]*\Z`).test(ref) &&
    isDict(id) &&
    id.size === 5 &&
    id.get("version") === 1 &&
    id.get("kind") === "unverified" &&
    id.get("item_kind") === "unknown" &&
    id.get("item_id") === ref &&
    id.get("claim") === ""
  );
}

export const unboundRound = (row: PyObject): boolean =>
  row.get("event") === "review-round" && (row.get("base") ?? null) === null;

export const skippedByPlan = (row: PyObject, target: string, fresh: boolean): boolean =>
  (fresh && nonDeciding(row)) || outsidePlan(row, target);

export function unboundCap(row: PyObject): boolean {
  return (
    row.get("event") === "review-cap" &&
    !row.has("base") &&
    ["ask", "close-and-redesign"].some((decision) => decision === row.get("decision"))
  );
}
