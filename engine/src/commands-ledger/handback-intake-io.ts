/**
 * Ledger read/write helpers for `handback-intake.ts`:
 * deduplication lookup, row serialization, and locked append.
 */
import { lstatSync } from "node:fs";

import type { Target } from "../commands/ledger/common.ts";
import type { StageCompletion } from "../commands/ledger/log-write.ts";
import { ledgerLines } from "../commands/ledger/reader.ts";
import {
  appendLocked,
  rowLine,
  appendPreflight,
  hostLine,
  prepareHostId,
} from "../commands/ledger/store.ts";
import { finish, handled } from "../commands/shared/result.ts";
import type { Pointer } from "../receipt-archive.ts";
import type { IntakeResult, prepareReceipt } from "../receipt.ts";
import { markWrite } from "../slice-router/wrote.ts";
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

type Receipt = Pick<ReturnType<typeof prepareReceipt>, "preview" | "save">;
type Entry = {
  ts: string;
  repo: string;
  ref: string;
  run: string | null;
  identity: object;
  seal: { key: string; version: string };
};
const archiveFailure = () =>
  finish(
    handled(1, [
      "action: restore the receipt engine and write access to the private receipt directory, then rerun handback",
    ]),
  );

export function archiveOnly(directory: string, receipt: Receipt): void {
  checkReceiptsDir(directory);
  try {
    markWrite();
    receipt.save();
  } catch {
    archiveFailure();
  }
}

export type Pair = {
  stage: StageCompletion;
  check: () => void;
  line: (host: string) => string;
  paired: () => boolean;
};
export function pairedCompletion(target: Target): Pair {
  let line: ((host: string) => string) | undefined;
  let validate: (() => boolean) | undefined;
  const stage: StageCompletion = (destination, row, check) => {
    if (destination.real !== target.real) deferNow("completion ledger changed");
    const duplicate = check();
    validate = check;
    if (!duplicate) line = row;
    return !duplicate;
  };
  return {
    stage,
    check: () => {
      target.check();
      validate?.();
    },
    line: (host: string) => line?.(host) ?? "",
    paired: () => line !== undefined,
  };
}

function checkRotation(target: Target, first: string): void {
  if (target.rotateAt <= 0) return;
  const size = lstatSync(target.real, { throwIfNoEntry: false })?.size ?? 0;
  if (size + Buffer.byteLength(first) + 1 >= target.rotateAt)
    deferNow("handback may rotate between receipt and completion");
}

export function commitReceipt(
  target: Target,
  vars: Readonly<Record<string, string | undefined>>,
  receipt: Receipt,
  entry: Entry,
  completion: Pair,
): string {
  checkReceiptsDir(target.ledger + ".receipts");
  appendPreflight(target.real, target.rotateAt);
  const host = prepareHostId(vars);
  const result = receipt.preview();
  const pointer = result.pointer ?? deferNow("missing receipt pointer");
  const { ts, repo, ref, run, identity, seal } = entry;
  const first = (id: string) => buildRow(result, ts, repo, ref, run, identity, seal, id);
  if (completion.paired()) checkRotation(target, first(host.value ?? "0".repeat(32)));
  let summary: string | undefined;
  const state = { saving: false };
  try {
    appendLocked(
      target.real,
      true,
      () => {
        const seen = hasReceiptRow(
          target.ledger,
          repo,
          ref,
          run,
          pointer,
          result.sidecar ?? null,
          result.check,
        );
        const line =
          seen && !completion.paired()
            ? undefined
            : hostLine(vars, (id) => (seen ? "" : first(id)) + completion.line(id));
        markWrite();
        state.saving = true;
        summary = receipt.save().summary;
        return line;
      },
      completion.check,
      target.rotateAt,
    );
  } catch (error) {
    if (!state.saving) throw error;
    if (summary === undefined) return archiveFailure();
    return finish(handled(1, ["action: restore write access to --ledger and rerun handback"]));
  }
  return summary ?? archiveFailure();
}
