/** Row formatting and write-prerequisite checks for `orch.py report`. */
import { randomUUID } from "node:crypto";

import { refIdentity } from "../commands/ledger/attempt.ts";
import { localStamp } from "../commands/ledger/clock.ts";
import { hostIdPath } from "../commands/ledger/host-dir.ts";
import { rowLine } from "../commands/ledger/note.ts";
import { isAbsent } from "../commands/shared/sandbox.ts";
import { pythonRegex } from "../parity/regex.ts";
import { deferNow } from "./types.ts";

const VERSION = pythonRegex(String.raw`^(?:[0-9]+\.[0-9]+\.[0-9]+|unknown)\Z`);

export function requireReportVersion(skillVersion: string | undefined): string {
  if (skillVersion === undefined || !VERSION.test(skillVersion))
    return deferNow("skill version needs Python");
  return skillVersion;
}

/** Defer before any lock or write when creating a missing host-id would spawn `flock`. */
export function requireExistingHostId(caller: Readonly<Record<string, string | undefined>>): void {
  if ((caller.AO_HOST_ID ?? "").trim() === "" && isAbsent(hostIdPath(caller)))
    deferNow("host id needs Python");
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
