import { distinctOccurrences, rowTruthy, validSignature } from "../../backlog/distinct.ts";
import { ledgerRefKey, UnsupportedBacklog, type Row } from "../../backlog/identity.ts";
import { backlogMicros } from "../../backlog/timestamp.ts";
import { pyRepr } from "../../core/entry.ts";
import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { shown } from "../../supervision/text.ts";
import { appendLine } from "../ledger/store.ts";
import { deferNow, deferralReason } from "../shared/result.ts";

export { distinctOccurrences, validSignature };
export { gateKind } from "../../backlog/distinct.ts";
type Identity = readonly [repo: string, number: number];
type Closed = readonly [stamp: number, identity: Identity];

function timestamp(value: unknown, offset = false): number | null {
  try {
    return backlogMicros(value, offset);
  } catch (error) {
    if (error instanceof UnsupportedBacklog) return deferNow(error.message);
    throw error;
  }
}

/** Oldest unlinked friction in the inclusive rolling window; times are microseconds. */
export function oldestInWindow(
  now: number,
  entries: readonly (readonly [number, Row])[],
  preference: unknown,
  fallback: number,
): string | null {
  const window =
    typeof preference === "number" && preference > 0 && Number.isFinite(preference)
      ? preference
      : fallback;
  let oldest: number | null = null;
  for (const [, row] of entries) {
    if (
      row.event !== "friction" ||
      !validSignature(row.signature) ||
      rowTruthy(row.unlinked) ||
      rowTruthy(row.issue)
    )
      continue;
    const stamp = timestamp(row.ts);
    if (stamp !== null && stamp <= now && now - stamp <= window * 86400 * 1e6)
      oldest = oldest === null ? stamp : Math.min(oldest, stamp);
  }
  return oldest === null ? null : new Date(Math.floor(oldest / 1000)).toISOString().slice(0, 10);
}

export function indexCachedSignatures(
  entry: Row,
  identity: Identity,
  now: number,
  active: Map<string, Identity>,
  closed: Map<string, Closed>,
): void {
  if (entry.state === "closed" && rowTruthy(entry.signature_unverified)) return;
  if (!Array.isArray(entry.signatures)) return;
  for (const value of entry.signatures as unknown[]) {
    if (!validSignature(value)) continue;
    if (entry.state === "open") {
      if (!active.has(value)) active.set(value, identity);
    } else {
      const stamp = timestamp(entry.closed_at, true);
      if (stamp === null || stamp > now) continue;
      const prior = closed.get(value);
      if (
        prior === undefined ||
        stamp > prior[0] ||
        (stamp === prior[0] &&
          (identity[0] > prior[1][0] || (identity[0] === prior[1][0] && identity[1] > prior[1][1])))
      )
        closed.set(value, [stamp, identity]);
    }
  }
}

export function closedReference(closed: Closed | undefined, stamp: number): string | null {
  if (closed === undefined) return "";
  if (stamp <= closed[0]) return null;
  return `https://github.com/${closed[1][0]}/issues/${closed[1][1]}`;
}

export function signal(
  source: string,
  parts: readonly string[],
  stamp: string,
  options: {
    repo?: string;
    ref?: string;
    runId?: string;
    component: string;
  },
): Record<string, string> {
  const nonAscii = pythonRegex(String.raw`[^\x00-\x7f]`);
  const invalid = pythonRegex(String.raw`[^a-z0-9._/-]+`, "g");
  const edges = pythonRegex(String.raw`^[-./_]+|[-./_]+\Z`, "g");
  const tokens = parts.map((part) => {
    if (nonAscii.test(part)) return deferNow("friction signal casefold needs Python");
    return (
      strip(part).toLowerCase().replaceAll(invalid, "-").replaceAll(edges, "").slice(0, 160) ||
      "unknown"
    );
  });
  const signature = tokens.join(":");
  const row: Record<string, string> = {
    event: "friction",
    signature,
    source,
    ts: stamp,
    repo: options.repo === undefined || options.repo === "" ? "unknown" : options.repo,
    ref: ledgerRefKey(options.ref) ?? source,
    category: "unknown",
    severity: "P3",
    component: options.component,
    note: signature,
  };
  if (options.runId !== undefined && options.runId !== "") row.run_id = options.runId;
  return row;
}

export function filingProposal(
  signature: string,
  closedRef: string,
  available: number,
  full: boolean,
): string {
  const marker = ` with <!-- orch:friction-signature ${signature} -->`;
  const prefix = closedRef ? `reopen ${closedRef} or file a follow-up for ` : "file an issue for ";
  if (full) return prefix + signature + marker;
  const space = available - Array.from(prefix + marker).length;
  if (space > 1) return prefix + shown(signature, space) + marker;
  const hint = closedRef
    ? "rerun board --full for the follow-up proposal"
    : "rerun board --full for the filing proposal";
  return hint.length <= available ? hint : "";
}

/** Append a friction signal row under the ledger lock; returns a warning note on write error. */
export function appendSignal(
  path: string,
  row: Record<string, string>,
  opts: { durable?: boolean; rotateAt?: number } = {},
): string | undefined {
  try {
    appendLine(
      path,
      `${JSON.stringify(row)}\n`,
      opts.durable ?? true,
      undefined,
      undefined,
      opts.rotateAt,
    );
    return undefined;
  } catch (error) {
    if (deferralReason(error) !== undefined) throw error;
    return `note: could not record friction signal; restore write access to ${pyRepr(path)}`;
  }
}
