/** Row formatting and write-prerequisite checks for `orch.py report`. */
import { randomUUID } from "node:crypto";

import { refIdentity } from "../commands/ledger/attempt.ts";
import { localStamp } from "../commands/ledger/clock.ts";
import { rowLine } from "../commands/ledger/note.ts";
import { exactCallerIso } from "../commands/shared/caller-zone.ts";
import { pythonRegex } from "../parity/regex.ts";
import { deferNow } from "./types.ts";

const VERSION = pythonRegex(String.raw`^(?:[0-9]+\.[0-9]+\.[0-9]+|unknown)\Z`);

export function requireReportVersion(skillVersion: string | undefined): string {
  if (skillVersion === undefined || !VERSION.test(skillVersion))
    return deferNow("skill version needs Python");
  return skillVersion;
}

/** `ts` of a row, in the caller's zone as Python takes it; an unknown zone defers. */
export const reportStamp = (caller: Readonly<Record<string, string | undefined>>): string =>
  exactCallerIso(caller, new Date());

export type ReportRowFields = {
  repo: string;
  event: string;
  kind: string;
  silent: boolean;
  host: string;
  skillVersion: string;
  ts?: string;
};

export function formatReportRow(fields: ReportRowFields): string {
  return rowLine({
    event: "report",
    ts: fields.ts ?? localStamp(new Date()),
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
