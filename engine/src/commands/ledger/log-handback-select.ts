// Read-only checks and race detection for a single implementer selection.
import { realpathSync, statSync } from "node:fs";
import { dirname, relative } from "node:path";

import { parseJson } from "../selection/io.ts";
import { deferNow } from "../shared/result.ts";
import type { Target } from "./common.ts";
import { toplevel, type LogCheckout } from "./log-repo.ts";
import { ledgerLines, suffixesOf } from "./reader.ts";
import { appendPreflight } from "./store.ts";

export function safeAttemptTarget(target: Target, checked: LogCheckout): void {
  try {
    if (!statSync(dirname(target.real)).isDirectory())
      deferNow("handback ledger folder needs Python");
  } catch {
    deferNow("handback ledger folder needs Python");
  }
  let checkout: string;
  try {
    checkout = realpathSync(toplevel(checked.root) ?? checked.root.cwd);
  } catch {
    return deferNow("checkout path needs Python");
  }
  const fromCheckout = relative(checkout, target.real);
  if (fromCheckout === "" || (!fromCheckout.startsWith("../") && fromCheckout !== ".."))
    deferNow("handback ledger inside checkout");
  appendPreflight(target.real);
  if (suffixesOf(target.real).some((name) => name.startsWith(".archive-")))
    deferNow("handback archives need Python");
}

function selection(line: string, repo: string, ref: string, run: string): Record<string, unknown> {
  const row = parseJson(line);
  if (typeof row !== "object" || row === null || Array.isArray(row))
    return deferNow("handback receipt needs Python");
  const selected = row as Record<string, unknown>;
  if (
    selected.event !== "select" ||
    selected.repo !== repo ||
    selected.ref !== ref ||
    (selected.role !== undefined && selected.role !== "implementer") ||
    selected.run_id !== run ||
    (Object.hasOwn(selected, "worker_run") && selected.worker_run !== run)
  )
    deferNow("handback receipt needs Python");
  return selected;
}

export function handbackSelection(
  target: Target,
  checked: LogCheckout,
  repo: string,
  ref: string,
  run: string,
): { row: Record<string, unknown>; check: () => boolean } {
  safeAttemptTarget(target, checked);
  const snapshot = (): string[] =>
    [...ledgerLines(target.real, { stable: true })].map((line) => line.text);
  const lines = snapshot();
  if (lines.length !== 1) deferNow("handback receipts need Python");
  const row = selection(lines[0] ?? "", repo, ref, run);
  const check = (): boolean => {
    const current = snapshot();
    if (current.length !== 1 || current[0] !== lines[0]) deferNow("handback ledger changed");
    return false;
  };
  return { row, check };
}
