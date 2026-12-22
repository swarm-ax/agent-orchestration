// The base facts a GitHub status snapshot carries (orch_landing_base `policy_blob_digest`,
// `policy_blob_oid_from_graphql`, `base_tip_oid_from_graphql`); a field GitHub omitted fails closed.
import { createHash } from "node:crypto";

import { isAscii } from "../../../commands-dispatch/pycompat.ts";
import { pythonRegex } from "../../../parity/regex.ts";
import { Defer } from "../../review/report-text.ts";
import { isDict } from "./py-json.ts";
import type { PyJson } from "./py-json.ts";

export const HEX_OID = pythonRegex(String.raw`^(?:[0-9a-f]{40}|[0-9a-f]{64})\Z`);
const SHA256_HEX = pythonRegex(String.raw`^[0-9a-f]{64}\Z`);

/** `oid.lower()` when that is a 40 or 64 digit hex id (no non-ASCII letter lowercases to hex). */
function lowerOid(oid: PyJson | undefined): string | null {
  const lower = typeof oid === "string" ? oid.toLowerCase() : "";
  return HEX_OID.test(lower) ? lower : null;
}

/** `policy_blob_digest`: sha256 of the two policy blob ids, `""` for a missing file; Python's
 * ASCII encoding raises on any other text, so that defers. */
export function policyBlobDigest(orchOid: string, agentsOid: string): string {
  if (!isAscii(orchOid + agentsOid)) throw new Defer("Python's ASCII encoding rejects this id");
  return createHash("sha256").update(`${orchOid}\0${agentsOid}`).digest("hex");
}

/** `valid_policy_blob_oid`: a 64 digit lowercase hex digest. */
export const validPolicyBlobOid = (value: PyJson | undefined): boolean =>
  typeof value === "string" && SHA256_HEX.test(value);

/**
 * `policy_blob_oid_from_graphql`: `[false, null]` when GitHub omitted a blob field, `[true, null]`
 * when one is malformed or not a Blob, else `[true, digest]` (a null field is a missing file).
 */
export function policyBlobOidFromGraphql(repo: PyJson | undefined): [boolean, string | null] {
  if (!isDict(repo) || !repo.has("orchestrationBlob") || !repo.has("agentsBlob"))
    return [false, null];
  const oids: string[] = [];
  for (const field of ["orchestrationBlob", "agentsBlob"]) {
    const entry = repo.get(field);
    if (entry === null) {
      oids.push("");
      continue;
    }
    const oid =
      isDict(entry) && entry.get("__typename") === "Blob" ? lowerOid(entry.get("oid")) : null;
    if (oid === null) return [true, null];
    oids.push(oid);
  }
  const [orch = "", agents = ""] = oids;
  return [true, policyBlobDigest(orch, agents)];
}

/** `base_tip_oid_from_graphql`: the lowered `baseRef.target.oid`, else null. */
export function baseTipOidFromGraphql(repo: PyJson | undefined): string | null {
  if (!isDict(repo)) return null;
  const ref = repo.get("baseRef");
  const target = isDict(ref) ? ref.get("target") : null;
  return lowerOid(isDict(target) ? target.get("oid") : null);
}
