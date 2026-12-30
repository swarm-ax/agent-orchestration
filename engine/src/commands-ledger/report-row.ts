/** Row formatting and write-prerequisite checks for `orch.py report`. */
import { randomUUID } from "node:crypto";

import { refIdentity } from "../commands/ledger/attempt.ts";
import { localStamp } from "../commands/ledger/clock.ts";
import { rowLine } from "../commands/ledger/note.ts";
import { pythonRegex } from "../parity/regex.ts";
import { rejectInput } from "./report-refusal.ts";

const VERSION = pythonRegex(String.raw`^(?:[0-9]+\.[0-9]+\.[0-9]+|unknown)\Z`);

export function requireReportVersion(skillVersion: string | undefined): string {
  if (skillVersion === undefined || !VERSION.test(skillVersion))
    return rejectInput("skill version needs Python");
  return skillVersion;
}

export type ReportRowFields = {
  repo: string;
  event: string;
  kind: string;
  silent: boolean;
  host: string;
  skillVersion: string;
};

export function formatReportRow(fields: ReportRowFields): string {
  return rowLine({
    event: "report",
    ts: localStamp(new Date()),
    repo: fields.repo,
    ref: fields.event,
    kind: fields.kind,
    silent: fields.silent,
    ref_identity: refIdentity(fields.repo, fields.event),
    host_id: fields.host,
    idempotency_key: randomUUID().replaceAll("-", ""),
    skill_version: fields.skillVersion,
  });
}
