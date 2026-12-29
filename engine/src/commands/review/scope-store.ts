import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import type { Aliases } from "../landing/identity.ts";
import { appendPreflight, ledgerPath } from "../ledger/store.ts";
import type { CommandResult } from "../shared/result.ts";
import { reviewEntries } from "./ledger-read.ts";
import * as h from "./node-round-helpers.ts";
import { reviewLine, reviewWriter } from "./review-append.ts";
import { underReviewsLock } from "./reviews-lock.ts";
import * as r from "./scope-ref.ts";

type Receipt = Record<string, string> & {
  repo: string;
  ref: string;
  base: string;
  head: string;
  role: string;
  family: string;
};

type Entry = Parameters<typeof r.scopeMatch>[0];
export type Call = {
  subject: r.Subject;
  aliases: Aliases;
  full: boolean;
  /** `--repo-dir` and `--catalog` as a hold command repeats them. */
  root: string;
  catalog: string;
};

/** A local label whose stored identity is not the plain one this port writes. */
function unplain(entry: Entry, row: Receipt): boolean {
  const id = entry.get("ref_identity");
  if (entry.get("ref") !== row.ref) return id instanceof Map && id.get("local_id") === row.ref;
  return !(
    entry.get("repo") === row.repo &&
    id instanceof Map &&
    id.size === 4 &&
    id.get("version") === 1 &&
    id.get("kind") === "local" &&
    id.get("namespace") === row.repo &&
    id.get("local_id") === row.ref &&
    !entry.has("ref_shadow")
  );
}

/** A row of another event: it may carry evidence only Python projects. */
function otherEvent(entry: Entry, row: Receipt, subject: r.Subject): boolean {
  const event = entry.get("event");
  if (typeof event === "string" && event.includes("correction")) return true;
  if (subject.claim === undefined) return unplain(entry, row);
  return r.mentions(entry, subject.claim.item);
}

type Seen = {
  diffs: r.Diff[];
  advisory: string;
  held: boolean;
  unknown: boolean;
  matched: number;
  conflict: boolean;
};

/** Whether an implementation row holds this receipt, or carries evidence only Python reads. */
function admission(entry: Entry, row: Receipt, call: Call, seen: Seen): void {
  if (!r.sameProject(entry, row.repo, call.aliases)) {
    const found = r.otherProject(entry, call.subject);
    seen.held ||= found === "hold";
    seen.unknown ||= found === "defer";
  } else if (
    call.subject.claim === undefined &&
    entry.has("ref_identity") &&
    entry.get("repo") === row.repo
  ) {
    seen.unknown ||= unplain(entry, row);
  }
}

function compare(entry: Entry, row: Receipt, call: Call, seen: Seen): void {
  if ((entry.get("ref") ?? "") === "" && !entry.has("ref_identity")) return;
  const { eligible, diff, repeated } = r.scopeMatch(entry, call.subject, call.aliases);
  if (diff && !seen.diffs.some((d) => d.current === diff.current && d.shadow === diff.shadow)) {
    if (seen.advisory === "" && !repeated) seen.advisory = r.advisoryLine(call.subject, diff);
    seen.diffs.push(diff);
  }
  if (!eligible || entry.get("base") !== row.base || entry.get("head") !== row.head) return;
  seen.matched += 1;
  seen.conflict ||= Object.entries(row).some(([key, value]) => entry.get(key) !== value);
}

function verdict({ unknown, held, matched, conflict }: Seen) {
  if (unknown) return "identity";
  if (held) return "hold";
  if (matched > 1) return "multiple";
  if (conflict) return "conflict";
  return matched === 1 ? "repeat" : "new";
}

function prior(path: string, row: Receipt, call: Call) {
  const seen: Seen = {
    diffs: [],
    advisory: "",
    held: false,
    unknown: false,
    matched: 0,
    conflict: false,
  };
  for (const [, entry] of reviewEntries(path, { strict: true, validate: true })) {
    if (entry.get("event") !== "implementation") {
      seen.unknown ||= otherEvent(entry, row, call.subject);
      continue;
    }
    admission(entry, row, call, seen);
    compare(entry, row, call, seen);
  }
  const state = verdict(seen);
  return { state, diffs: seen.diffs, advisory: state === "hold" ? "" : seen.advisory };
}

export function recordScope(
  path: string,
  config: h.RoundAssets,
  env: h.Env,
  row: Receipt,
  now: unknown,
  lines: string[],
  call: Call,
): CommandResult {
  const receipt = [
    `implementation receipt: ${row.ref} ${row.base}..${row.head}; ${row.role} ${row.family}`,
    ...lines,
    "",
  ].join("\n");
  const reply = (exitCode: number, stdout: string) => ({
    status: "handled" as const,
    exitCode,
    stdout,
    stderr: "",
  });
  const error = (message: string, advisory = "") => reply(1, `${advisory}action: ${message}\n`);
  const conflict =
    "use the original effective author for this range or reconcile its scope receipt";
  const hold = () => reply(3, r.holdLine(call.subject, call.root, path, call.catalog));
  try {
    const real = ledgerPath(path, true);
    const first = prior(real, row, call);
    if (first.state === "identity") return { status: "defer", reason: "scope receipt identity" };
    if (first.state === "hold") return hold();
    if (first.state === "multiple") return { status: "defer", reason: "scope receipt multiple" };
    const { identity, key } = call.subject;
    const unresolved = key === undefined || key.kind === "claim";
    if (first.state === "new" && call.full && unresolved)
      return { status: "defer", reason: "scope unresolved ref advice" };
    const version = h.installedVersion();
    const write = reviewWriter(real, config, { env, skillVersion: version });
    const event: Record<string, unknown> = { ...row, ts: h.nowIso(now), ref_identity: identity };
    if (first.diffs.length > 0) event.ref_shadow = first.diffs;
    write.check();
    appendPreflight(real);
    reviewLine(event, { host: "dry", key: "0".repeat(32), version });
    try {
      mkdirSync(dirname(real), { recursive: true });
      return underReviewsLock(real, undefined, () => {
        const current = prior(real, row, call);
        if (current.state === "hold") return hold();
        if (current.state === "repeat") return reply(0, current.advisory + receipt);
        if (current.state === "conflict") return error(conflict, current.advisory);
        if (current.state !== "new")
          return error("reconcile conflicting scope author receipts for the current range");
        write(event, () => undefined);
        return reply(0, current.advisory + receipt);
      });
    } catch {
      return error("restore access to the implementation ledger");
    }
  } catch {
    return { status: "defer" as const, reason: "scope ledger preflight" };
  }
}
