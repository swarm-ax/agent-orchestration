import { createHash } from "node:crypto";

import { pyDumps } from "../landing/forge/executable.ts";
import type { PyJson } from "../landing/forge/py-json.ts";
import { byCodePoint } from "../landing/forge/py-value.ts";
import { instant } from "../ledger/gate-rows.ts";
import { deferNow } from "../shared/result.ts";
import { cellOf, extraColumns, parseDecisions, type DecisionEntry } from "./item-meta.ts";
import type { Layout, Row } from "./table.ts";

function decisionId(id: string, entry: DecisionEntry): string {
  const fields = [
    '"at": ' + JSON.stringify(entry.at),
    ...(entry.question === undefined ? [] : ['"question": ' + JSON.stringify(entry.question)]),
    '"source": ' + JSON.stringify(entry.source),
    '"text": ' + JSON.stringify(entry.text),
  ];
  return createHash("sha256")
    .update(`[${JSON.stringify(id)}, {${fields.join(", ")}}]`)
    .digest("hex");
}

export type Candidate = { id: string; stamp: number; item: string; decision: DecisionEntry };

export function decisions(layout: Layout, row: Row, rejected: ReadonlySet<string>): Candidate[] {
  return parseDecisions(cellOf(row, extraColumns(layout), "decisions")).flatMap((decision) => {
    const id = decisionId(row.id, decision);
    if (rejected.has(id)) return [];
    const stamp = instant(decision.at)?.micros ?? deferNow("unsupported decision timestamp");
    return [{ id, stamp, item: row.id, decision }];
  });
}

export function rejectedIds(raw: string): Set<string> | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw === "" ? "[]" : raw);
  } catch {
    return undefined;
  }
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) return undefined;
  return new Set(value);
}

export const dumpRejected = (keys: ReadonlySet<string>): string =>
  pyDumps([...keys].sort(byCodePoint).map((key): PyJson => key));

export const questionSince = (asked: string): number =>
  asked === "" ? -Infinity : (instant(asked)?.micros ?? deferNow("unsupported question timestamp"));
