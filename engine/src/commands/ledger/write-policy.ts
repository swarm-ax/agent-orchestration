import { ASSETS_ENV } from "../../core/assets.ts";

type LedgerWriteArgs = {
  readonly now: string | undefined;
  readonly ledger: string | undefined;
  readonly assets: string | undefined;
};

export const SKIP_REASON =
  "--now and no explicit ledger location; to record it, rerun with --ledger <ledger.jsonl>";
export const SKIP_NOTE = `note: ledger write skipped with ${SKIP_REASON}`;

/** Mirror the fixed-clock rule in orch_ledger_writes.py using the caller's environment. */
export function fixedClockWriteNote(
  args: LedgerWriteArgs,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const explicit = [args.ledger, args.assets, env[ASSETS_ENV]].some(
    (value) => (value ?? "") !== "",
  );
  if ((args.now ?? "") === "" || explicit) return undefined;
  return SKIP_NOTE;
}
