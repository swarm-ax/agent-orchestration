import { closeSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { openSegment } from "../ledger/reader.ts";

export type Row = Record<string, unknown>;
type PR = { forge: string; repo: string; id: string | number; head_sha: string };
export type Claim = { owner_ref: string; state: "active" | "clear" } & (
  | { path: string }
  | { admin_dir: string }
  | { branch: string }
  | { pr: PR }
);
export function object(value: unknown): Row {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("expected an ownership object");
  return value as Row;
}

export const text = (value: unknown): value is string =>
  typeof value === "string" &&
  value.trim() !== "" &&
  !pythonRegex(String.raw`[\0\r\n]`, "u").test(value);
export function bytes(path: string): Buffer {
  const segment = openSegment(path, () => {
    throw new Error("ownership file unreadable");
  });
  if (!segment) throw new Error("ownership file missing");
  try {
    return readFileSync(segment.fd);
  } finally {
    closeSync(segment.fd);
  }
}
function prClaim(value: unknown, repo: string): PR {
  const { forge, repo: named, id, head_sha } = object(value);
  if (
    !text(forge) ||
    !text(named) ||
    named.toLowerCase() !== repo.toLowerCase() ||
    !(text(id) || (typeof id === "number" && Number.isSafeInteger(id) && id > 0)) ||
    !text(head_sha) ||
    !pythonRegex(String.raw`^[0-9a-f]{40}(?:[0-9a-f]{24})?$`, "iu").test(head_sha)
  )
    throw new Error("invalid ownership PR");
  return { forge, repo, id, head_sha };
}
function canonicalPath(path: unknown): string {
  if (!text(path) || !isAbsolute(path)) throw new Error("invalid ownership path");
  const canonical = realpathSync(path);
  if (!text(canonical)) throw new Error("invalid canonical path");
  return canonical;
}

const branchRef = pythonRegex(
  String.raw`^refs/heads/(?![/.])(?!.*(?:/\.|\.\.|@\{|//|\.lock(?:/|$)))[^\x00-\x20\x7f~^:?*\[\\]+(?<![./])\Z`,
);
export function locators(
  row: Row,
  owner_ref: string,
  state: "active" | "clear",
  repo: string,
): Claim[] {
  const claims: Claim[] = [];
  if (row.path !== undefined) claims.push({ owner_ref, state, path: canonicalPath(row.path) });
  if (row.admin_dir !== undefined)
    claims.push({ owner_ref, state, admin_dir: canonicalPath(row.admin_dir) });
  if (row.branch !== undefined) {
    if (!text(row.branch)) throw new Error("invalid ownership branch");
    const branch = row.branch.startsWith("refs/heads/") ? row.branch : "refs/heads/" + row.branch;
    if (!branchRef.test(branch)) throw new Error("invalid ownership branch");
    claims.push({ owner_ref, state, branch });
  }
  if (row.pr !== undefined) claims.push({ owner_ref, state, pr: prClaim(row.pr, repo) });
  if (claims.length === 0) throw new Error("no verified ownership locator");
  return claims;
}
