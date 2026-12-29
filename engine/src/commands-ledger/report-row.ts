/** Row formatting and write-prerequisite checks for `orch.py report`. */
import { randomUUID } from "node:crypto";

import { refIdentity } from "../commands/ledger/attempt.ts";
import { rowLine } from "../commands/ledger/note.ts";
import { pythonRegex } from "../parity/regex.ts";
import { deferNow } from "./types.ts";

const VERSION = pythonRegex(String.raw`^(?:[0-9]+\.[0-9]+\.[0-9]+|unknown)\Z`);

// Report keeps the full event ID. Leave path-like IDs and Python's forge claims to Python.
const LOCAL_EVENT = pythonRegex(
  String.raw`^(?!https?:-)(?!(?:pr[-_]+)?[0-9]+\Z)[a-z0-9](?:[a-z0-9._:-]*[a-z0-9._])?\Z`,
  "i",
);

export function localReportEvent(event: string): boolean {
  return LOCAL_EVENT.test(event);
}

export function requireReportVersion(skillVersion: string | undefined): string {
  if (skillVersion === undefined || !VERSION.test(skillVersion))
    return deferNow("skill version needs Python");
  return skillVersion;
}

export type ReportRowFields = {
  repo: string;
  event: string;
  kind: string;
  silent: boolean;
  refreshKey?: string | undefined;
  host: string;
  skillVersion: string;
  ts: string;
};

export function formatReportRow(fields: ReportRowFields): string {
  return rowLine({
    event: "report",
    ts: fields.ts,
    repo: fields.repo,
    ref: fields.event,
    kind: fields.kind,
    silent: fields.silent,
    ...(fields.refreshKey === undefined ? {} : { plan_refresh: fields.refreshKey }),
    ref_identity: refIdentity(fields.repo, fields.event),
    host_id: fields.host,
    idempotency_key: randomUUID().replaceAll("-", ""),
    skill_version: fields.skillVersion,
  });
}
