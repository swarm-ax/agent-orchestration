import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { refIdentity } from "../ledger/attempt.ts";
import { appendPreflight, ledgerPath } from "../ledger/store.ts";
import type { CommandResult } from "../shared/result.ts";
import * as h from "./node-round-helpers.ts";
import { rereadOnce } from "./read-journal.ts";
import { reviewLine, reviewWriter } from "./review-append.ts";
import { underReviewsLock } from "./reviews-lock.ts";
import { filedLabel, prior, type Receipt } from "./scope-prior.ts";

export function recordScope(
  path: string,
  config: h.RoundAssets,
  env: h.Env,
  typed: Receipt,
  now: unknown,
  lines: string[],
): CommandResult {
  const raw = typed.ref;
  const clean = filedLabel(raw);
  if (clean === undefined) return { status: "defer", reason: "scope non-local ref" };
  const row = { ...typed, ref: clean };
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
    const state = rereadOnce(() => prior(real, row, raw));
    if (state === "identity") return { status: "defer", reason: "scope receipt identity" };
    if (state === "multiple") return { status: "defer", reason: "scope receipt multiple" };
    const version = h.installedVersion();
    const write = reviewWriter(real, config, { env, skillVersion: version });
    const event = { ...row, ts: h.nowIso(now), ref_identity: refIdentity(row.repo, raw) };
    write.check();
    appendPreflight(real);
    reviewLine(event, { host: "dry", key: "0".repeat(32), version });
    try {
      mkdirSync(dirname(real), { recursive: true });
      return underReviewsLock(real, undefined, () => {
        const current = rereadOnce(() => prior(real, row, raw));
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
