import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { refIdentity, safeRef } from "../ledger/attempt.ts";
import { appendPreflight, ledgerPath } from "../ledger/store.ts";
import type { CommandResult } from "../shared/result.ts";
import { reviewEntries } from "./ledger-read.ts";
import * as h from "./node-round-helpers.ts";
import { reviewLine, reviewWriter } from "./review-append.ts";
import { underReviewsLock } from "./reviews-lock.ts";
import { sameRefIdentity, type RefIdentity } from "./scope-ref.ts";

type Receipt = Record<string, string> & {
  repo: string;
  ref: string;
  base: string;
  head: string;
  role: string;
  family: string;
};

function prior(path: string, row: Receipt, expectedId: RefIdentity) {
  let seen = false;
  let conflict = false;
  for (const [, entry] of reviewEntries(path, { strict: true, validate: true })) {
    const id = entry.get("ref_identity");
    if (entry.get("ref") !== row.ref) {
      if (id instanceof Map && id.get("local_id") === row.ref) return "identity";
      continue;
    }
    if (
      entry.get("repo") !== row.repo ||
      !sameRefIdentity(id, expectedId) ||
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
    conflict = Object.keys(row).some((key) => entry.get(key) !== row[key]);
  }
  return conflict ? "conflict" : seen ? "repeat" : "new";
}

export function recordScope(
  path: string,
  config: h.RoundAssets,
  env: h.Env,
  row: Receipt,
  now: unknown,
  lines: string[],
  identity?: RefIdentity,
  rawRef?: string,
): CommandResult {
  const refId = identity ?? (safeRef(row.ref) ? refIdentity(row.repo, row.ref) : undefined);
  if (refId === undefined) return { status: "defer", reason: "scope non-local ref" };
  const ok = {
    status: "handled" as const,
    exitCode: 0,
    stdout: [
      `implementation receipt: ${row.ref} ${row.base}..${row.head}; ${row.role} ${row.family}`,
      ...lines,
      "",
    ].join("\n"),
    stderr: "",
  };
  const error = (message: string) => ({
    status: "handled" as const,
    exitCode: 1,
    stdout: `action: ${message}\n`,
    stderr: "",
  });
  const conflict =
    "use the original effective author for this range or reconcile its scope receipt";
  try {
    const real = ledgerPath(path, true);
    const state = prior(real, row, refId);
    if (state === "identity") {
      if (env.AO_ALLOW_PYTHON === "0" && refId.kind !== "local") {
        const quoted = `'${(rawRef ?? row.ref).replaceAll("'", "'\\''")}'`;
        return {
          status: "handled" as const,
          exitCode: 3,
          stdout:
            `action: hold review; name the canonical project and run orch review-round --cap ` +
            `--repo-dir . --repo-name "$CANONICAL_PROJECT" --ref ${quoted} --ledger ${path}\n`,
          stderr: "",
        };
      }
      return { status: "defer", reason: "scope receipt identity" };
    }
    if (state === "multiple") return { status: "defer", reason: "scope receipt multiple" };
    const version = h.installedVersion();
    const write = reviewWriter(real, config, { env, skillVersion: version });
    const event = { ...row, ts: h.nowIso(now), ref_identity: refId };
    write.check();
    appendPreflight(real);
    reviewLine(event, { host: "dry", key: "0".repeat(32), version });
    try {
      mkdirSync(dirname(real), { recursive: true });
      return underReviewsLock(real, undefined, () => {
        const current = prior(real, row, refId);
        if (current === "repeat") return ok;
        if (current === "conflict") return error(conflict);
        if (current !== "new")
          return error("reconcile conflicting scope author receipts for the current range");
        write(event, () => undefined);
        return ok;
      });
    } catch {
      return error("restore access to the implementation ledger");
    }
  } catch {
    return { status: "defer" as const, reason: "scope ledger preflight" };
  }
}
