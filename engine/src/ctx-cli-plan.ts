import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import type { PlanCatalog, PlanState } from "./plan-catalog/entry.ts";
import {
  assertNonEmptyText,
  assertWellFormedNoNul,
  canonicalJson,
  SessionContextError,
} from "./session-ctx/entry.ts";

type Options = Record<string, string | boolean | undefined>;

export async function readPlanTable(
  operand: string,
  flag = "<plan.md>",
): Promise<{ path: string; order: string[]; state: PlanState; repo: string | undefined }> {
  assertWellFormedNoNul(operand, flag);
  if (!operand.endsWith(".md")) throw new SessionContextError("Pass a Markdown plan file");
  const path = join(realpathSync(dirname(operand)), basename(operand));
  const { readStableRetry } = await import("./plan-catalog/files.ts");
  const { parseTable } = await import("./plan-catalog/boundary.ts");
  const { importTable } = await import("./plan-catalog/projection.ts");
  const { nextClock } = await import("./plan-catalog/crdt.ts");
  const { extractPlanRepo } = await import("./plan-catalog/queries.ts");
  const bytes = readStableRetry(path, readFileSync).bytes;
  const table = parseTable(bytes);
  if (!table) throw new SessionContextError("Add an Items table inside Current state");
  return {
    path,
    order: [...table.rows.keys()],
    state: importTable(table, nextClock("markdown-import", 0)),
    repo: extractPlanRepo(bytes.toString("utf8")),
  };
}

async function readCheckedPlan(options: Options) {
  const file = assertNonEmptyText(
    typeof options.file === "string" ? options.file : undefined,
    "--file (required)",
  );
  assertWellFormedNoNul(file, "--file");
  if (!file.endsWith(".md")) throw new SessionContextError("Pass a Markdown plan file");
  const path = join(realpathSync(dirname(file)), basename(file));
  const { readStableRetry } = await import("./plan-catalog/files.ts");
  const { parseTable } = await import("./plan-catalog/boundary.ts");
  const { importTable } = await import("./plan-catalog/projection.ts");
  const { nextClock } = await import("./plan-catalog/crdt.ts");
  const {
    blankIndentedHeadings,
    decodeCellNoBom,
    validateItemMarkersNoBom,
    validateSingleCurrentState,
  } = await import("./plan-catalog/queries.ts");
  const rawBytes = readStableRetry(path, readFileSync).bytes;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(rawBytes);
  } catch {
    throw new Error("Invalid Items table: invalid UTF-8");
  }
  validateItemMarkersNoBom(text);
  validateSingleCurrentState(text);
  const table = parseTable(Buffer.from(blankIndentedHeadings(text), "utf8"));
  if (!table) throw new SessionContextError("Add an Items table inside Current state");
  const order = [...table.rows.keys()];
  const state = importTable(table, nextClock("markdown-import", 0));
  const prIssueIdx = table.columns.findIndex((c) => c.key === "prIssue");
  if (prIssueIdx !== -1) {
    for (const [id, row] of table.rows) {
      const rawCell = row[prIssueIdx];
      const item = state[id];
      if (rawCell !== undefined && item?.fields.prIssue) {
        item.fields.prIssue = { ...item.fields.prIssue, value: decodeCellNoBom(rawCell) };
      }
    }
  }
  return { path, text, order, state };
}

export async function planLookupCommand(options: Options): Promise<string> {
  const ref = assertNonEmptyText(
    typeof options.ref === "string" ? options.ref : undefined,
    "--ref (required)",
  );
  const { path, text, order, state } = await readCheckedPlan(options);
  const { extractPlanRepo, lookupByRef } = await import("./plan-catalog/queries.ts");
  const res = lookupByRef(state, ref, order, extractPlanRepo(text));
  const matches = res.matches.map(({ id, state: s, title, prIssue, matchedRef }) => ({
    id,
    state: s,
    title,
    prIssue,
    matchedRef,
  }));
  if (options.json === true) {
    return (
      canonicalJson({ file: path, ref, normalized: res.normalized?.key ?? null, matches }) + "\n"
    );
  }
  if (matches.length === 0) return `lookup: 0 matches for ${ref}\n`;
  return matches.map((m) => `${m.id} [${m.state}] ${m.title} (${m.prIssue})`).join("\n") + "\n";
}

export async function planReadyCommand(options: Options): Promise<string> {
  const { path, text, order, state } = await readCheckedPlan(options);
  const { parseStatePrefixes } = await import("./plan-catalog/states.ts");
  const { readyItems } = await import("./plan-catalog/ready.ts");
  const { heldItems } = await import("./plan-catalog/pauses.ts");
  const { pendingReservations, readReceipts } = await import("./plan-catalog/receipts.ts");
  const json = options["state-prefixes-json"];
  const prefixes = parseStatePrefixes(typeof json === "string" ? json : undefined);
  const held = heldItems(text, state, order);
  const pending = pendingReservations(readReceipts(path), state, order, prefixes, held);
  const reserved = new Set([...held, ...pending.map((reservation) => reservation.item)]);
  const ready = readyItems(state, order, prefixes, reserved);
  if (options.json === true) return canonicalJson({ file: path, pending, ready }) + "\n";
  const lines = [
    ...pending.map((p) => `reconcile: ${p.item} --dispatch ${p.step} request ${p.request}`),
    ...ready.map((r) => `${r.id} (height ${r.height}) ${r.title}`),
  ];
  return lines.length === 0 ? "ready: 0 items\n" : lines.join("\n") + "\n";
}

async function checkTable(path: string): Promise<void> {
  const { readStableRetry } = await import("./plan-catalog/files.ts");
  const { parseTable } = await import("./plan-catalog/boundary.ts");
  let table;
  try {
    table = parseTable(readStableRetry(path, readFileSync).bytes);
  } catch (error) {
    throw new SessionContextError(error instanceof Error ? error.message : String(error));
  }
  if (!table) throw new SessionContextError("Add an Items table inside Current state");
}

async function withCatalog<T>(
  file: string,
  need: "table" | "database" | "none",
  work: (catalog: PlanCatalog, name: string) => T,
): Promise<T> {
  assertWellFormedNoNul(file, "--file");
  if (!file.endsWith(".md")) throw new SessionContextError("Pass a Markdown plan file");
  const path = join(realpathSync(dirname(file)), basename(file));
  const database = path.slice(0, -3) + ".catalog.sqlite";
  if (need === "database" && !existsSync(database))
    throw new SessionContextError(`No structured state for ${path}; run plan sync --file first`);
  if (need === "table") await checkTable(path);
  const { PlanCatalog } = await import("./plan-catalog/catalog.ts");
  const catalog = new PlanCatalog(dirname(path), database);
  try {
    return work(catalog, basename(path));
  } finally {
    catalog.close();
  }
}

export async function planSyncCommand(options: Options): Promise<string> {
  const file = assertNonEmptyText(
    typeof options.file === "string" ? options.file : undefined,
    "--file (required)",
  );
  const rollback = options.rollback === true;
  const resume = options["resume-structured"] === true;
  if (rollback && resume)
    throw new SessionContextError("Pass --rollback or --resume-structured, not both");
  const status = await withCatalog(
    file,
    rollback || resume ? "database" : "table",
    (catalog, name) =>
      rollback
        ? catalog.enterMarkdownRollback(name)
        : resume
          ? catalog.resumeStructured(name)
          : catalog.sync(name),
  );
  const active = status.status === "deferred" && status.reason === "Markdown rollback is active";
  if (status.status !== "synced" && !(rollback && active))
    throw new SessionContextError(status.reason);
  if (options.json === true) return canonicalJson(status) + "\n";
  return rollback ? "sync: Markdown rollback is active\n" : `sync: synced ${status.digest}\n`;
}

export async function planCatalogStream(): Promise<string> {
  const request = JSON.parse(readFileSync(0, "utf8")) as Record<string, unknown>;
  const { op, file, base, text } = request;
  if (op !== "commit" || typeof file !== "string" || typeof base !== "string")
    throw new Error("Invalid plan-catalog request");
  if (typeof text !== "string") throw new Error("Invalid plan-catalog request");
  return JSON.stringify(
    await withCatalog(file, "none", (catalog, name) => catalog.commit(name, base, text)),
  );
}
