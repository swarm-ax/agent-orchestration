import { normalizeObserved } from "../../commands-dispatch/observed.ts";
import {
  openDispatchJournal,
  prepareReceiptInput,
  readReceipt,
  receiptAssets,
} from "../../commands-dispatch/receipt-lookup.ts";
import { flagValue, readArgs, type DispatchEnv } from "../../commands-dispatch/result.ts";
import { shorthandScope } from "../../commands-dispatch/shorthand-scope.ts";
import { verified } from "../../commands-dispatch/verdict-settings.ts";
import { stampAndHarness } from "../../commands-dispatch/verdict-stamp.ts";
import { contextMismatch, requireAttempt } from "../../commands-dispatch/verdict-state.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow, handled, type CommandResult } from "../shared/result.ts";
import { isThreadId } from "./item-meta.ts";

export const THREAD_HARNESS = pythonRegex(String.raw`^[a-z0-9][a-z0-9._-]*\Z`);
export const OWNER_RE = pythonRegex(String.raw`^(?:(no)|yes\s*:\s*(\S.*))\Z`, "i");
export const WORK_TYPE = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]*\Z`);
export const LAUNCH_KEY = pythonRegex(String.raw`^launch-[0-9a-f]{32}\Z`);
export const PLAIN_RUN_ID = pythonRegex(String.raw`^[A-Za-z0-9._:/-]+\Z`);
export const SUSPICIOUS_REPO = pythonRegex(
  String.raw`[/\\]|^\.|^t3-[a-f0-9]{6,}$|^wt(?:-|$)|-[a-f0-9]{8,}$`,
  "i",
);

/**
 * Verifies `item --dispatch --thread --thread-harness --selection --observed` against the ledger
 * receipt using the existing read-only dispatch-check helpers. Defers on any mismatch, missing
 * setting, scope issue, or unported case so Python handles it with zero writes.
 */
export function checkSelectionDispatch(
  env: DispatchEnv & { env: Readonly<Record<string, string | undefined>> },
  item: string,
  thread: string,
  threadHarness: string,
  selection: string,
  observed: string,
  nowFlag: string | undefined,
  workerRun?: string,
): string | CommandResult {
  const argv = [
    "--ref",
    item,
    "--selection",
    selection,
    "--observed",
    observed,
    "--harness",
    threadHarness,
    ...(workerRun === undefined ? [] : ["--worker-run", workerRun]),
    ...(nowFlag === undefined ? [] : ["--now", nowFlag]),
  ];
  const args = readArgs(
    argv,
    ["--ref", "--selection", "--observed", "--harness", "--worker-run", "--now"],
    [],
  );
  const dEnv = { cwd: env.cwd, assetsPath: env.assetsPath, repoRoot: env.repoRoot, env: env.env };
  const input = { ref: item, selection, ledger: undefined, now: nowFlag };
  const prepared = prepareReceiptInput(input, dEnv);
  const journal = openDispatchJournal(prepared, dEnv, observed === "-" ? undefined : observed);
  const assets = receiptAssets(dEnv, prepared.assetsPath);
  const file = normalizeObserved(args, dEnv, assets, prepared.assetsPath);
  const found = readReceipt(input, prepared, assets, journal, dEnv, false);
  if (typeof found === "string" || found.row.role === "orchestrator")
    deferNow("selection check needs Python");
  if (shorthandScope(item, found, dEnv).status !== "allow")
    deferNow("selection scope needs Python");
  const checked = requireAttempt(args, found, dEnv);
  if (file?.worker !== undefined && file.worker !== thread)
    return handled(1, ["action: use an observation for the recorded worker and run"]);
  if (contextMismatch(args, found.row) !== undefined) deferNow("selection context mismatch");
  const { aliasHarness } = stampAndHarness(args, env.env, env.cwd, prepared.assetsPath);
  const settings = verified(
    found.row,
    {
      provider: flagValue(args, "--provider"),
      model: flagValue(args, "--model"),
      effort: flagValue(args, "--effort"),
      tier: flagValue(args, "--service-tier"),
      executed: flagValue(args, "--executed-model"),
    },
    assets,
    prepared.assetsPath,
    file?.catalog,
    aliasHarness,
  );
  if (settings.missing.length > 0 || !isThreadId(thread))
    deferNow("selection settings need Python");
  return checked.run;
}
