import { dirname, join, resolve } from "node:path";

import * as receipts from "../commands-dispatch/receipt-lookup.ts";
import { budgetOptions, capped } from "../commands-dispatch/verdict-holds.ts";
import * as ad from "../commands/review/node-round-adapters.ts";
import { repoAliases } from "../commands/review/node-round-io.ts";
import { admitRound } from "../commands/review/round-admission.ts";
import { assetsPath } from "../core/entry.ts";
import type { KeyedRun } from "../rpc-idempotency.ts";

type Ns = Readonly<Record<string, unknown>>;
type At = Parameters<typeof receipts.receiptAssets>[0] & { env: NodeJS.ProcessEnv };

export const given = (value: unknown): value is string => typeof value === "string" && value !== "";
const text = (value: unknown) => (typeof value === "string" ? value : undefined);

/** The receipt's repository, or `undefined` when `lookup` would refuse the selection. */
function selected(ns: Ns, selection: string, at: At): string | undefined {
  const input = { ref: String(ns.ref), selection, ledger: text(ns.ledger), now: text(ns.now) };
  const prepared = receipts.prepareReceiptInput(input, at);
  const assets = receipts.receiptAssets(at, prepared.assetsPath);
  const journal = receipts.openDispatchJournal(prepared, at);
  const found = receipts.readReceipt(input, prepared, assets, journal, at);
  return typeof found === "string" ? undefined : text(found.row.repo);
}

/**
 * `revalidate_key` for the ledger gates: true when admission passes, no cap decision names the ref
 * and, for a dispatch, the review budget is not spent. It throws or is false for everything else.
 */
export function stands(command: string, ns: Ns, caller: Parameters<KeyedRun>[2]): boolean {
  const { cwd, env } = caller;
  const admission = admitRound(ns, cwd, env);
  const { root, label } = admission;
  const { map } = admission.assets;
  const aliases = repoAliases(map);
  const named = (name: string) =>
    ad.repoOf(name, { cwd: root, env }, (repo) => aliases.get(repo) ?? repo);
  const assets = given(ns.assets) ? ns.assets : assetsPath(env, env.HOME ?? "");
  const at = { cwd, env, repoRoot: root, assetsPath: assets };
  const selection = command === "dispatch-check" ? text(ns.selection) : undefined;
  const repo = selection === undefined ? named(text(ns.repo) ?? "") : selected(ns, selection, at);
  if (repo === undefined || admission.admissionHold(repo) !== undefined || admission.hasMixed(repo))
    return false;
  const options = budgetOptions(map, at, given(ns.repo_dir) || repo === named(""));
  const ledger = resolve(cwd, text(ns.ledger) ?? join(dirname(assets), "ledger.jsonl"));
  const read = { events: ["review-round", "review-cap"], strict: true, validate: true };
  const rows = Array.from(ad.reviewEntries(ledger, read), ([, row]) => row).filter(
    (row) => row.get("ref") === label,
  );
  // `historical` reconciles rows that repeat or miss their run.
  const runs = new Set(rows.map((row) => row.get("run_id")).filter(given));
  const plain = runs.size === rows.length;
  if (!plain || rows.some((row) => row.get("event") === "review-cap")) return false;
  if (command !== "review-round" && capped(rows, { repo, ref: label }, options)) return false;
  admission.verify();
  return true;
}
