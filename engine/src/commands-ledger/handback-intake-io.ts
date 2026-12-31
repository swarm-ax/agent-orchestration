/**
 * Ledger read/write helpers for `handback-intake.ts`:
 * deduplication lookup, row serialization, and locked append.
 */
import { lstatSync } from "node:fs";

import { rowLine } from "../commands/ledger/note.ts";
import { ledgerLines } from "../commands/ledger/reader.ts";
import {
  appendLocked,
  appendPreflight,
  hostLine,
  prepareHostId,
} from "../commands/ledger/store.ts";
import { finish, handled } from "../commands/shared/result.ts";
import type { Pointer } from "../receipt-archive.ts";
import type { IntakeResult } from "../receipt.ts";
import { deferNow } from "./types.ts";

type Row = Record<string, unknown>;

function samePointer(a: unknown, b: Pointer | null): boolean {
  if (b === null) return a === null || a === undefined;
  if (a === null || typeof a !== "object" || Array.isArray(a)) return false;
  const item = a as Partial<Pointer>;
  return (
    Object.keys(item).length === 3 &&
    item.path === b.path &&
    item.mode === b.mode &&
    item.sha256 === b.sha256
  );
}

function hasReceiptRow(
  ledger: string,
  repo: string,
  ref: string,
  run: string | null,
  pointer: Pointer,
  sidecar: Pointer | null,
  check: string,
): boolean {
  for (const line of ledgerLines(ledger, {
    events: ["handback-receipt"],
    refs: [ref],
    stable: true,
  })) {
    const parsed: unknown = JSON.parse(line.text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const row = parsed as Row;
    if (
      row.event === "handback-receipt" &&
      row.repo === repo &&
      row.ref === ref &&
      (row.run_id ?? null) === run &&
      row.check === check &&
      samePointer(row.pointer, pointer) &&
      samePointer(row.sidecar, sidecar)
    )
      return true;
  }
  return false;
}

function buildRow(
  result: IntakeResult,
  ts: string,
  repo: string,
  ref: string,
  run: string | null,
  identity: object,
  seal: { key: string; version: string },
  host: string,
): string {
  const row: Record<string, unknown> = {};
  if (result.pointer !== undefined) row.pointer = result.pointer;
  // Python adds a missing `sidecar` after the result's fields.
  if (result.sidecar !== undefined) row.sidecar = result.sidecar;
  row.check = result.check;
  if (result.status !== undefined) row.status = result.status;
  if (result.pr !== undefined) row.pr = result.pr;
  if (result.head !== undefined) row.head = result.head;
  if (result.observed !== undefined) row.observed = result.observed;
  row.sidecar ??= null;
  row.event = "handback-receipt";
  row.ts = ts;
  row.repo = repo;
  row.ref = ref;
  row.run_id = run;
  row.ref_identity = identity;
  row.host_id = host;
  row.idempotency_key = seal.key;
  row.skill_version = seal.version;
  return rowLine(row);
}

function checkReceiptsDir(path: string): void {
  let info: ReturnType<typeof lstatSync> | undefined;
  try {
    info = lstatSync(path, { throwIfNoEntry: false });
  } catch {
    deferNow("receipt directory cannot be examined");
  }
  if (!info) return;
  if (!info.isDirectory() || (info.mode & 0o777) !== 0o700)
    deferNow("receipt directory is not a private directory");
}

export type CommittedReceipt = { result: IntakeResult; summary: string };

export function commitReceipt(
  target: { ledger: string; real: string; rotateAt: number; check: () => void },
  vars: Readonly<Record<string, string | undefined>>,
  archive: () => { result: IntakeResult; pointer: Pointer; summary: string },
  ts: string,
  repo: string,
  ref: string,
  run: string | null,
  identity: object,
  seal: { key: string; version: string },
): CommittedReceipt {
  checkReceiptsDir(`${target.ledger}.receipts`);
  appendPreflight(target.real, target.rotateAt);
  prepareHostId(vars);
  let committed: CommittedReceipt | undefined;
  const state = { saving: false };
  try {
    appendLocked(
      target.real,
      true,
      () => {
        state.saving = true;
        const { result, pointer, summary } = archive();
        committed = { result, summary };
        const savedSidecar = result.sidecar ?? null;
        if (hasReceiptRow(target.ledger, repo, ref, run, pointer, savedSidecar, result.check))
          return undefined;
        return hostLine(vars, (host) => buildRow(result, ts, repo, ref, run, identity, seal, host));
      },
      target.check,
      target.rotateAt,
    );
  } catch (error) {
    if (!state.saving) throw error;
    // Once archiving begins the caller cannot safely replay the operation through Python.
    return finish(
      handled(1, [
        committed === undefined
          ? "action: restore the receipt engine and write access to the private receipt directory, then rerun handback"
          : "action: restore write access to --ledger and rerun handback",
      ]),
    );
  }
  if (committed === undefined) deferNow("receipt intake did not complete");
  return committed;
}
