import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { appendPreflight, ledgerPath } from "../ledger/store.ts";
import { deferralReason, type CommandResult } from "../shared/result.ts";
import * as h from "./node-round-helpers.ts";
import { rereadOnce } from "./read-journal.ts";
import type { Git } from "./refs.ts";
import { reviewLine, reviewWriter } from "./review-append.ts";
import { underReviewsLock, type ReviewsLock } from "./reviews-lock.ts";
import {
  checkLocks,
  newLabelDefer,
  prior,
  resolveScopeInput,
  type Receipt,
} from "./scope-prior.ts";

export interface RecordScopeOptions {
  readonly git?: Git | undefined;
  readonly full?: boolean | undefined;
}

export function recordScope(
  path: string,
  config: h.RoundAssets,
  where: { cwd: string; env: h.Env },
  typed: Receipt,
  now: unknown,
  lines: string[],
  locks?: ReviewsLock,
  options?: RecordScopeOptions,
): CommandResult {
  const raw = typed.ref;
  const resolved = resolveScopeInput(typed.repo, raw, where, options?.git);
  if (resolved === undefined) return { status: "defer", reason: "scope remote URL" };
  if (options?.full === true && !resolved.verified)
    return { status: "defer", reason: "scope receipt identity" };
  const row = { ...typed, ref: resolved.label };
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
  const held = (state: "identity" | "multiple") => ({
    status: "defer" as const,
    reason: `scope receipt ${state}`,
  });
  try {
    const real = ledgerPath(path, true);
    const state = rereadOnce(() => prior(real, row, raw, resolved));
    if (state === "identity" || state === "multiple") return held(state);
    const python = newLabelDefer(real, where);
    if (python !== undefined) return { status: "defer", reason: python };
    const version = h.installedVersion();
    const write = reviewWriter(real, config, { env: where.env, skillVersion: version });
    const event = { ...row, ts: h.nowIso(now), ref_identity: resolved.identity };
    write.check();
    appendPreflight(real);
    checkLocks(real);
    reviewLine(event, { host: "dry", key: "0".repeat(32), version });
    try {
      mkdirSync(dirname(real), { recursive: true });
      return underReviewsLock(real, locks, () => {
        // Under the lock the answer is the early one or a defer, never an error of its own: the
        // lock file is already there, so a defer leaves the tree as the other writer did.
        const unread = { status: "defer" as const, reason: "scope ledger preflight" };
        let current: ReturnType<typeof prior>;
        try {
          current = rereadOnce(() => prior(real, row, raw, resolved));
        } catch {
          return unread;
        }
        if (current === "identity" || current === "multiple") return held(current);
        if (current === "repeat") return ok;
        if (current === "conflict") return error(conflict);
        try {
          write(event, () => undefined);
        } catch (cause) {
          if (deferralReason(cause) === undefined) throw cause;
          return unread;
        }
        return ok;
      });
    } catch {
      return error("restore access to the implementation ledger");
    }
  } catch {
    return { status: "defer" as const, reason: "scope ledger preflight" };
  }
}
