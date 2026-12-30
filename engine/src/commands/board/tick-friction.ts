import { createHash, randomUUID } from "node:crypto";

import { cleanRef } from "../../projection/clean-ref.ts";
import { rowLine } from "../ledger/note.ts";
import { appendBestEffort } from "../ledger/store.ts";
import { isAscii } from "../review/report-text.ts";
import { deferNow } from "../selection/types.ts";
import type { BoardEnv } from "./sandbox.ts";
import type { TickHost } from "./state.ts";
import { FRACTION, rows, UNMODELLED, type Row } from "./tick-fast-rows.ts";
import { prepareLedgerAppend } from "./tick-quality.ts";

const FAILURE = "unapproved-fast-tier";

function labels(row: Row, repo: string | undefined): Record<string, string> {
  const own = row.repo === undefined || row.repo === null || row.repo === "" ? repo : row.repo;
  const { ref } = row;
  if (own !== undefined && typeof own !== "string") deferNow(UNMODELLED);
  if (typeof ref === "string" && !isAscii(ref)) deferNow(UNMODELLED);
  return {
    ...(typeof own === "string" && own !== "" ? { repo: own } : {}),
    ...(typeof ref === "string" ? { ref: cleanRef(ref) ?? "item" } : {}),
  };
}

function recorded(ledger: string): Set<unknown> {
  const keys = new Set<unknown>();
  for (const row of rows(ledger, FAILURE))
    if (row.event === "friction" && row.failure_class === FAILURE) keys.add(row.thread_key);
  return keys;
}

export const switchAction = (thread: string): string =>
  `switch ${thread} to default; check the provider's default config`;

export function frictionRow(
  row: Row,
  thread: string,
  now: string,
  repo: string | undefined,
): Record<string, string> {
  return {
    event: "friction",
    ts: now.replace(FRACTION, ""),
    category: "tool-economy",
    severity: "P2",
    failure_class: FAILURE,
    component: "skill:agent-orchestration",
    thread_key: createHash("sha256").update(thread).digest("hex"),
    note: "Observed fast service tier without a matching active approval.",
    ...labels(row, repo),
  };
}

export function recordFriction(
  env: BoardEnv,
  host: TickHost,
  ledger: string,
  friction: readonly Record<string, string>[],
): () => string | undefined {
  const plan = prepareLedgerAppend(env, host);
  if (plan.kind !== "ready") return deferNow(UNMODELLED);
  recorded(ledger);
  const record = (): string | undefined => {
    const lines = (): string[] => {
      const host_id = plan.hostId.ensure();
      const seen = recorded(ledger);
      return friction
        .filter((row) => !seen.has(row.thread_key))
        .map((row) => {
          const idempotency_key = randomUUID().replaceAll("-", "");
          return rowLine({ ...row, host_id, idempotency_key, skill_version: plan.version });
        });
    };
    return appendBestEffort(plan.real, lines, plan.limit)
      ? undefined
      : "note: restore ledger write access to record service-tier friction";
  };
  return record;
}
