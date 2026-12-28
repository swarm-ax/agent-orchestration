/**
 * Ledger read/write helpers for `handback-intake.ts`: active-receipt window scanning,
 * deduplication lookup, row serialization, and the locked append that never falls back.
 */
import { aliasRepo, repoAliases } from "../commands/landing/identity.ts";
import { refIdentity } from "../commands/ledger/attempt.ts";
import { ledgerLines } from "../commands/ledger/reader.ts";
import {
  appendLocked,
  appendPreflight,
  hostLine,
  prepareHostId,
} from "../commands/ledger/store.ts";
import { finish } from "../commands/shared/result.ts";
import type { YamlMap } from "../core/yaml.ts";
import type { Pointer } from "../receipt-archive.ts";
import type { IntakeResult } from "../receipt.ts";
import { markWrite } from "../slice-router/wrote.ts";
import { deferNow, handled } from "./types.ts";

const BLOCKED_ACTIVE = new Set(["select", "dispatch", "dispatch-check", "complete"]);

type Row = Record<string, unknown>;

function inWindow(ts: unknown, nowMs: number, windowMs: number): boolean {
  if (typeof ts !== "string") return false;
  const parsed = Date.parse(ts);
  if (!Number.isFinite(parsed)) return false;
  const age = nowMs - parsed;
  return age >= 0 && age <= windowMs;
}

export function scanLedger(
  ledger: string,
  ref: string,
  repo: string,
  assets: YamlMap,
  nowMs: number,
  windowMs: number,
): { hasPr: boolean; hasActive: boolean } {
  let hasPr = false;
  let hasActive = false;
  const aliases = repoAliases(assets);
  for (const line of ledgerLines(ledger, { refs: [ref], stable: true })) {
    const parsed: unknown = JSON.parse(line.text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const row = parsed as Row;
    const isNonForgeReceipt = row.event === "handback-receipt" && row.check !== "forge";
    // Python binds PRs by the stored name and resolves active receipts through aliases.
    if (
      row.repo === repo &&
      !isNonForgeReceipt &&
      (typeof row.pr === "string" || typeof row.pr_url === "string")
    )
      hasPr = true;
    if (aliasRepo(row.repo, aliases) !== repo) continue;
    const event = row.event;
    if (event === "complete") hasActive = true;
    else if (
      typeof event === "string" &&
      BLOCKED_ACTIVE.has(event) &&
      inWindow(row.ts, nowMs, windowMs)
    )
      hasActive = true;
  }
  return { hasPr, hasActive };
}

function samePointer(a: unknown, b: Pointer | null): boolean {
  if (b === null) return a === null || a === undefined;
  if (a === null || typeof a !== "object" || Array.isArray(a)) return false;
  const item = a as Partial<Pointer>;
  return item.path === b.path && item.mode === b.mode && item.sha256 === b.sha256;
}

function hasReceiptRow(
  ledger: string,
  repo: string,
  ref: string,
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
      (row.run_id ?? null) === null &&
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
  seal: { key: string; version: string },
  host: string,
): string {
  const row: Record<string, unknown> = {};
  if (result.pointer !== undefined) row.pointer = result.pointer;
  row.sidecar = result.sidecar ?? null;
  row.check = result.check;
  if (result.status !== undefined) row.status = result.status;
  if (result.pr !== undefined) row.pr = result.pr;
  if (result.head !== undefined) row.head = result.head;
  if (result.observed !== undefined) row.observed = result.observed;
  row.event = "handback-receipt";
  row.ts = ts;
  row.repo = repo;
  row.ref = ref;
  row.run_id = null;
  row.ref_identity = refIdentity(repo, ref);
  row.host_id = host;
  row.idempotency_key = seal.key;
  row.skill_version = seal.version;
  return `${JSON.stringify(row)}\n`;
}

export type CommittedReceipt = { result: IntakeResult; summary: string };

export function commitReceipt(
  target: { ledger: string; real: string; rotateAt: number; check: () => void },
  vars: Readonly<Record<string, string | undefined>>,
  archive: () => { result: IntakeResult; pointer: Pointer; summary: string },
  ts: string,
  repo: string,
  ref: string,
  seal: { key: string; version: string },
): CommittedReceipt {
  appendPreflight(target.real);
  prepareHostId(vars);
  let committed: CommittedReceipt | undefined;
  const lock = { held: false };
  try {
    appendLocked(
      target.real,
      true,
      () => {
        markWrite(target.real);
        const { result, pointer, summary } = archive();
        committed = { result, summary };
        const savedSidecar = result.sidecar ?? null;
        if (hasReceiptRow(target.ledger, repo, ref, pointer, savedSidecar, result.check))
          return undefined;
        return hostLine(vars, (host) => buildRow(result, ts, repo, ref, seal, host));
      },
      () => {
        lock.held = true;
        target.check();
      },
      target.rotateAt,
    );
  } catch (error) {
    if (!lock.held) throw error;
    // The lock file and the archive may be on disk, so Python must not run the command again.
    const why = (error as Error).message.replaceAll("\n", " ");
    finish(
      handled(
        1,
        [],
        `error: receipt intake failed after taking the ledger lock: ${why}\n` +
          `action: inspect ${target.ledger} and ${target.ledger}.receipts before rerunning handback\n`,
      ),
    );
  }
  if (committed === undefined) deferNow("receipt intake did not complete");
  return committed;
}
