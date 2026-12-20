import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import type { PlanState } from "./plan-catalog/entry.ts";
import {
  assertNonEmptyText,
  assertWellFormedNoNul,
  canonicalJson,
  SessionContextError,
} from "./session-ctx/entry.ts";

type Options = Record<string, string | boolean | undefined>;

function option(options: Options, key: string): string | undefined {
  const value = options[key];
  return typeof value === "string" ? value : undefined;
}

export async function readPlanTable(
  operand: string,
  flag = "<plan.md>",
): Promise<{ path: string; order: string[]; state: PlanState }> {
  assertWellFormedNoNul(operand, flag);
  if (!operand.endsWith(".md")) throw new SessionContextError("Pass a Markdown plan file");
  const path = join(realpathSync(dirname(operand)), basename(operand));
  const { readStable } = await import("./plan-catalog/files.ts");
  const { parseTable } = await import("./plan-catalog/boundary.ts");
  const { importTable } = await import("./plan-catalog/projection.ts");
  const { nextClock } = await import("./plan-catalog/crdt.ts");
  const table = parseTable(readStable(path, readFileSync).bytes);
  if (!table) throw new SessionContextError("Add an Items table inside Current state");
  return {
    path,
    order: [...table.rows.keys()],
    state: importTable(table, nextClock("markdown-import", 0)),
  };
}

function resolveCatalogDb(planPath: string, requested: string | undefined): string {
  const candidate = requested ?? planPath.slice(0, -3) + ".catalog.sqlite";
  assertWellFormedNoNul(candidate, "--db");
  if (candidate.trim().length === 0 || candidate.endsWith("/"))
    throw new SessionContextError("Pass a SQLite file path to --db");
  return join(realpathSync(dirname(candidate)), basename(candidate));
}

export async function planLookupCommand(options: Options): Promise<string> {
  const file = assertNonEmptyText(option(options, "file"), "--file (required)");
  const ref = assertNonEmptyText(option(options, "ref"), "--ref (required)");
  const { path, order, state } = await readPlanTable(file, "--file");
  const { lookupByRef } = await import("./plan-catalog/queries.ts");
  const result = lookupByRef(state, ref, order);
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
  const { path, order, state } = await readPlanTable(file, "--file");
  const { computeReadyPlan } = await import("./plan-catalog/queries.ts");
  const result = computeReadyPlan(state, order, rawMode);
  const code = result.blockedByOverlap ? 2 : 0;
  if (options.json === true)
    return { output: canonicalJson({ file: path, ...result }) + "\n", code };
  const lines = result.ready.map(
    (entry) =>
      `ready: ${entry.id} (depth=${entry.depth}, path=${entry.criticalPath}) ${entry.title}`,
  );
  for (const overlap of result.overlaps) {
    lines.push(`overlap (${rawMode}): ${overlap.key} shared by ${overlap.items.join(", ")}`);
  }
  if (result.hasCycle) lines.push("warn: dependency cycle detected in plan");
  if (result.blockedByOverlap)
    lines.push("action: resolve overlapping refs or pass --overlap advisory");
  return { output: lines.join("\n") + (lines.length > 0 ? "\n" : ""), code };
}

export async function planSyncCommand(options: Options): Promise<{ output: string; code: number }> {
  const file = assertNonEmptyText(option(options, "file"), "--file (required)");
  assertWellFormedNoNul(file, "--file");
  if (!file.endsWith(".md")) throw new SessionContextError("Pass a Markdown plan file");
  const path = join(realpathSync(dirname(file)), basename(file));
  const rollback = options.rollback === true;
  const resume = options["resume-structured"] === true;
  if (rollback && resume)
    throw new SessionContextError("Pass only one of --rollback or --resume-structured");
  const mode = rollback
    ? "markdown"
    : resume
      ? "structured"
      : (option(options, "mode") ?? "structured");
  if (mode !== "structured" && mode !== "markdown")
    throw new SessionContextError("--mode must be structured or markdown");
  const dbPath = resolveCatalogDb(path, option(options, "db"));
  const { PlanCatalog } = await import("./plan-catalog/catalog.ts");
  const catalog = new PlanCatalog(dirname(path), dbPath);
  try {
    const result =
      mode === "markdown"
        ? catalog.enterMarkdownRollback(basename(path))
        : resume
          ? catalog.resumeStructured(basename(path))
          : catalog.sync(basename(path));
    const payload = { file: path, db: dbPath, mode, ...result };
    const ok =
      mode === "markdown"
        ? result.status === "deferred" && result.reason === "Markdown rollback is active"
        : result.status === "synced";
    const code = ok ? 0 : 2;
    if (options.json === true) return { output: canonicalJson(payload) + "\n", code };
    if (result.status === "synced") return { output: `synced: ${path}\n`, code };
    return { output: `${result.status} (${mode}): ${result.reason}\n`, code };
  } finally {
    catalog.close();
  }
}
