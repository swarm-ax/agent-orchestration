import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { pythonRegex } from "./parity/regex.ts";
import type { PlanState } from "./plan-catalog/entry.ts";
import type { PlanPauses } from "./plan-catalog/pauses.ts";
import {
  assertNonEmptyText,
  assertWellFormedNoNul,
  canonicalJson,
  SessionContextError,
} from "./session-ctx/entry.ts";

const dispatchReceiptKey = pythonRegex(String.raw`^(?:launch|complete|milestone)-[0-9a-f]{32}\Z`);

type PendingReservation = { key: string; item: string; step: string };

function readPendingReservations(planPath: string): PendingReservation[] {
  const receiptPath = `${planPath}.dispatch.json`;
  let raw: string;
  try {
    raw = readFileSync(receiptPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new SessionContextError("restore the plan's dispatch receipts before retrying");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new SessionContextError("restore the plan's dispatch receipts before retrying");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new SessionContextError("restore the plan's dispatch receipts before retrying");
  }
  const pending: PendingReservation[] = [];
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (
      !dispatchReceiptKey.test(key) ||
      typeof value !== "object" ||
      value === null ||
      Array.isArray(value)
    ) {
      throw new SessionContextError("restore the plan's dispatch receipts before retrying");
    }
    const record = value as Record<string, unknown>;
    if (
      typeof record.item !== "string" ||
      typeof record.step !== "string" ||
      typeof record.state !== "string"
    ) {
      throw new SessionContextError("restore the plan's dispatch receipts before retrying");
    }
    if (!("thread" in record) && !("retired" in record)) {
      pending.push({ key, item: record.item, step: record.step });
    }
  }
  return pending;
}

type Options = Record<string, string | boolean | undefined>;

function option(options: Options, key: string): string | undefined {
  const value = options[key];
  return typeof value === "string" ? value : undefined;
}

export async function readPlanTable(
  operand: string,
  flag = "<plan.md>",
): Promise<{
  path: string;
  order: string[];
  state: PlanState;
  text: string;
  repo: string | undefined;
}> {
  assertWellFormedNoNul(operand, flag);
  if (!operand.endsWith(".md")) throw new SessionContextError("Pass a Markdown plan file");
  const path = join(realpathSync(dirname(operand)), basename(operand));
  const { readStable } = await import("./plan-catalog/files.ts");
  const { parseTable } = await import("./plan-catalog/boundary.ts");
  const { importTable } = await import("./plan-catalog/projection.ts");
  const { nextClock } = await import("./plan-catalog/crdt.ts");
  const { extractPlanRepo } = await import("./plan-catalog/pauses.ts");
  const bytes = readStable(path, readFileSync).bytes;
  const text = bytes.toString("utf8");
  const table = parseTable(bytes);
  if (!table) throw new SessionContextError("Add an Items table inside Current state");
  return {
    path,
    order: [...table.rows.keys()],
    state: importTable(table, nextClock("markdown-import", 0)),
    text,
    repo: extractPlanRepo(text),
  };
}

export async function planLookupCommand(options: Options): Promise<string> {
  const file = assertNonEmptyText(option(options, "file"), "--file (required)");
  const ref = assertNonEmptyText(option(options, "ref"), "--ref (required)");
  const { path, order, state, repo } = await readPlanTable(file, "--file");
  const { lookupByRef } = await import("./plan-catalog/queries.ts");
  const result = lookupByRef(state, ref, order, repo);
  const matches = result.matches.map((match) => ({
    id: match.id,
    state: match.state,
    title: match.title,
    prIssue: match.prIssue,
    matchedRef: match.matchedRef,
  }));
  if (options.json === true) {
    return (
      canonicalJson({ file: path, ref, normalized: result.normalized?.key ?? null, matches }) + "\n"
    );
  }
  if (matches.length === 0) return `lookup: 0 matches for ${ref}\n`;
  return (
    matches
      .map((match) => `${match.id} [${match.state}] ${match.title} (${match.prIssue})`)
      .join("\n") + "\n"
  );
}

export async function planReadyCommand(
  options: Options,
): Promise<{ output: string; code: number }> {
  const file = assertNonEmptyText(option(options, "file"), "--file (required)");
  const rawMode = option(options, "overlap") ?? "advisory";
  if (rawMode !== "off" && rawMode !== "advisory" && rawMode !== "hold")
    throw new SessionContextError("--overlap must be off, advisory, or hold");
  assertWellFormedNoNul(file, "--file");
  if (!file.endsWith(".md")) throw new SessionContextError("Pass a Markdown plan file");
  const path = join(realpathSync(dirname(file)), basename(file));
  const { readStable } = await import("./plan-catalog/files.ts");
  const { parseTable } = await import("./plan-catalog/boundary.ts");
  const { importTable } = await import("./plan-catalog/projection.ts");
  const { nextClock } = await import("./plan-catalog/crdt.ts");
  const { blankIndentedHeadings, extractPlanPauses, extractPlanRepo, inferPauseRepo } =
    await import("./plan-catalog/pauses.ts");
  const text = readStable(path, readFileSync).bytes.toString("utf8");
  let pauses: PlanPauses;
  try {
    pauses = extractPlanPauses(text);
  } catch (error) {
    throw new SessionContextError(error instanceof Error ? error.message : "Invalid pause marker");
  }
  const table = parseTable(Buffer.from(blankIndentedHeadings(text), "utf8"));
  if (!table) throw new SessionContextError("Add an Items table inside Current state");
  const order = [...table.rows.keys()];
  const state = importTable(table, nextClock("markdown-import", 0));
  const repo = extractPlanRepo(text);
  const { computeReadyPlan } = await import("./plan-catalog/queries.ts");
  const pauseRepo = inferPauseRepo(text, repo);
  const baseResult = computeReadyPlan(state, order, rawMode, pauses, pauseRepo, repo);
  const allPending = readPendingReservations(path);
  const readyIds = new Set(baseResult.ready.map((entry) => entry.id));
  const pausedIds = new Set(baseResult.paused);
  const reserved = allPending.filter(
    (entry) => !pausedIds.has(entry.item) && readyIds.has(entry.item),
  );
  const reservedIds = new Set(reserved.map((entry) => entry.item));
  const result = {
    ...baseResult,
    ready: baseResult.ready.filter((entry) => !reservedIds.has(entry.id)),
    reserved,
  };
  const code = result.blockedByOverlap ? 2 : 0;
  if (options.json === true)
    return { output: canonicalJson({ file: path, ...result }) + "\n", code };
  const lines = result.reserved.map(
    (entry) => `reconcile: ${entry.item} --dispatch ${entry.step} request ${entry.key}`,
  );
  lines.push(
    ...result.ready.map(
      (entry) =>
        `ready: ${entry.id} (depth=${entry.depth}, path=${entry.criticalPath}) ${entry.title}`,
    ),
  );
  if (result.planPaused) lines.push("paused: plan");
  else for (const id of result.paused) lines.push(`paused: ${id}`);
  for (const overlap of result.overlaps) {
    lines.push(`overlap (${rawMode}): ${overlap.key} shared by ${overlap.items.join(", ")}`);
  }
  if (result.hasCycle) lines.push("warn: dependency cycle detected in plan");
  if (result.blockedByOverlap)
    lines.push("action: resolve overlapping refs or pass --overlap advisory");
  return { output: lines.join("\n") + (lines.length > 0 ? "\n" : ""), code };
}
