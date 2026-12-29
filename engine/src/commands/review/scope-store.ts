import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { refIdentity, safeRef } from "../ledger/attempt.ts";
import { appendPreflight, ledgerPath } from "../ledger/store.ts";
import type { CommandResult } from "../shared/result.ts";
import { reviewEntries, type Entry } from "./ledger-read.ts";
import * as h from "./node-round-helpers.ts";
import { reviewLine, reviewWriter } from "./review-append.ts";
import { underReviewsLock } from "./reviews-lock.ts";
import {
  aliasRepo,
  distinctForgeItem,
  isLegacyForgeMatch,
  sameForgeItem,
  sameRefIdentity,
  type Aliases,
  type RefIdentity,
} from "./scope-ref.ts";

type Receipt = Record<string, string> & {
  repo: string;
  ref: string;
  base: string;
  head: string;
  role: string;
  family: string;
};

type EntryMap = Entry[1];

function matchEntry(entry: EntryMap, row: Receipt, expectedId: RefIdentity, aliases: Aliases) {
  const id = entry.get("ref_identity");
  const entryRef = entry.get("ref");
  const literalMatch = entryRef === row.ref;
  const legacyMatch = !entry.has("ref_identity") && isLegacyForgeMatch(entryRef, expectedId);
  const forgeMatch = sameForgeItem(id, expectedId) || legacyMatch;
  if (literalMatch && distinctForgeItem(id, expectedId)) return "collision";
  if (!literalMatch && !forgeMatch) {
    return id instanceof Map && id.get("local_id") === row.ref ? "identity" : "skip";
  }
  const entryRepo = entry.get("repo");
  const sameRepo = entryRepo === row.repo || aliasRepo(entryRepo, aliases) === row.repo;
  if (!sameRepo || (!forgeMatch && !sameRefIdentity(id, expectedId)) || entry.has("ref_shadow")) {
    return "identity";
  }
  if (
    entry.get("event") !== "implementation" ||
    entry.get("base") !== row.base ||
    entry.get("head") !== row.head
  ) {
    return "skip";
  }
  return forgeMatch && !literalMatch ? "forge-alias" : "match";
}

function forgeAdvisory(id: RefIdentity, current: string, shadow: string): string | undefined {
  if (
    typeof id.authority !== "string" ||
    typeof id.repo_path !== "string" ||
    typeof id.item_id !== "string"
  ) {
    return undefined;
  }
  return `advisory: ${id.authority}/${id.repo_path}#${id.item_id} (scope) current=${current} shadow=${shadow}\n`;
}

function prior(
  path: string,
  row: Receipt,
  expectedId: RefIdentity,
  aliases: Aliases,
): { state: "new" | "repeat" | "conflict" | "identity" | "multiple"; advisory?: string } {
  let seen = false;
  let conflict = false;
  let advisory: string | undefined;
  for (const [, entry] of reviewEntries(path, { strict: true, validate: true })) {
    const kind = matchEntry(entry, row, expectedId, aliases);
    if (kind === "skip") continue;
    if (kind === "collision") {
      advisory ??= forgeAdvisory(expectedId, "same", "distinct");
      continue;
    }
    if (kind === "identity") return { state: "identity" };
    if (seen) return { state: "multiple" };
    seen = true;
    conflict = Object.keys(row).some((key) => entry.get(key) !== row[key]);
    if (kind === "forge-alias") advisory = forgeAdvisory(expectedId, "distinct", "same");
  }
  const state = conflict ? "conflict" : seen ? "repeat" : "new";
  return advisory === undefined ? { state } : { state, advisory };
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
  aliases: Aliases = new Map(),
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
    const { state } = prior(real, row, refId, aliases);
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
        const current = prior(real, row, refId, aliases);
        const withAdvisory = (res: typeof ok) =>
          current.advisory === undefined
            ? res
            : { ...res, stdout: `${current.advisory}${res.stdout}` };
        if (current.state === "repeat") return withAdvisory(ok);
        if (current.state === "conflict") {
          return current.advisory === undefined
            ? error(conflict)
            : {
                status: "handled" as const,
                exitCode: 1,
                stdout: `${current.advisory}action: ${conflict}\n`,
                stderr: "",
              };
        }
        if (current.state !== "new")
          return error("reconcile conflicting scope author receipts for the current range");
        write(event, () => undefined);
        return withAdvisory(ok);
      });
    } catch {
      return error("restore access to the implementation ledger");
    }
  } catch {
    return { status: "defer" as const, reason: "scope ledger preflight" };
  }
}
