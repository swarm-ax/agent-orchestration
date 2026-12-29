import { pythonRegex } from "../parity/regex.ts";
import { lstatSync, readRegularFile } from "../regular-file.ts";
import type { ReadJournal } from "./host-watch.ts";

const PRINTABLE = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);
const SUSPICIOUS_REPO = pythonRegex(
  String.raw`[/\\]|^\.|^t3-[a-f0-9]{6,}$|^wt(?:-|$)|-[a-f0-9]{8,}$`,
  "i",
);
const WORK_TYPE = pythonRegex(String.raw`^[a-z][a-z0-9_-]*\Z`);
const SNAPSHOT_STATES = new Set([
  "queued",
  "running",
  "waiting",
  "idle",
  "held",
  "quota",
  "closed",
  "complete",
  "completed",
  "done",
  "landed",
  "merged",
  "cancelled",
  "canceled",
  "aborted",
]);
const SNAPSHOT_ROLES = new Set(["implementer", "reviewer", "orchestrator"]);
const SNAPSHOT_WAIT_KINDS = new Set(["command", "approval", "provider-reset"]);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readSnapshotText(snapshotPath: string, journal?: ReadJournal): string | null | undefined {
  try {
    if (journal !== undefined) {
      const read = journal.readFile(snapshotPath);
      if (read.kind === "absent") return null;
      if (read.kind !== "file") return undefined;
      return utf8.decode(read.bytes);
    }
    const info = lstatSync(snapshotPath, { throwIfNoEntry: false });
    if (info === undefined) return null;
    if (!info.isFile()) return undefined;
    return utf8.decode(readRegularFile(snapshotPath));
  } catch {
    return undefined;
  }
}

function validRepo(repo: unknown): boolean {
  return (
    typeof repo === "string" &&
    repo !== "" &&
    repo !== "unknown" &&
    PRINTABLE.test(repo) &&
    !SUSPICIOUS_REPO.test(repo)
  );
}

function validHeader(record: Record<string, unknown>): record is Record<string, unknown> & {
  threads: unknown[];
} {
  if (!validRepo(record.repo) || !Array.isArray(record.threads)) return false;
  if ("signals" in record && (!Array.isArray(record.signals) || record.signals.length !== 0))
    return false;
  return true;
}

function validThreadOptionals(t: Record<string, unknown>): boolean {
  if ("work_type" in t && (typeof t.work_type !== "string" || !WORK_TYPE.test(t.work_type)))
    return false;
  if (
    "wait_kind" in t &&
    (typeof t.wait_kind !== "string" || !SNAPSHOT_WAIT_KINDS.has(t.wait_kind))
  )
    return false;
  if ("notifies" in t && typeof t.notifies !== "boolean") return false;
  if ("pending_work" in t && typeof t.pending_work !== "boolean") return false;
  return true;
}

function parseThreadEntry(item: unknown): { id: string; ref: string } | undefined {
  if (!isRecord(item)) return undefined;
  const { id, ref, state, role } = item;
  if (typeof id !== "string" || typeof ref !== "string") return undefined;
  if (typeof state !== "string" || typeof role !== "string") return undefined;
  if (!PRINTABLE.test(id) || !PRINTABLE.test(ref)) return undefined;
  if (id.trim() === "" || ref.trim() === "") return undefined;
  if (!SNAPSHOT_STATES.has(state) || !SNAPSHOT_ROLES.has(role)) return undefined;
  if (!validThreadOptionals(item)) return undefined;
  return { id, ref };
}

/** Strict subset of Python `_snapshot_data`: returns `undefined` on any error or uncertain shape. */
export function snapshotRefs(
  snapshotPath: string,
  journal?: ReadJournal,
): readonly string[] | undefined {
  const raw = readSnapshotText(snapshotPath, journal);
  if (raw === null) return [];
  if (raw === undefined) return undefined;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(data) || !validHeader(data)) return undefined;
  const ids = new Set<string>();
  const refs: string[] = [];
  for (const item of data.threads) {
    const entry = parseThreadEntry(item);
    if (entry === undefined || ids.has(entry.id)) return undefined;
    ids.add(entry.id);
    refs.push(entry.ref);
  }
  if (
    "owner_thread" in data &&
    (typeof data.owner_thread !== "string" || !ids.has(data.owner_thread))
  )
    return undefined;
  return refs;
}
