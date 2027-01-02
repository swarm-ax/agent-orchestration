import { normalizeObserved } from "../../commands-dispatch/observed.ts";
import {
  type Accepted,
  isRunId,
  openDispatchJournal,
  prepareReceiptInput,
  readReceipt,
  receiptAssets,
} from "../../commands-dispatch/receipt-lookup.ts";
import { flagValue, readArgs, type DispatchEnv } from "../../commands-dispatch/result.ts";
import { shorthandScope } from "../../commands-dispatch/shorthand-scope.ts";
import type { Plan as VerdictPlan } from "../../commands-dispatch/verdict-rows.ts";
import { verified } from "../../commands-dispatch/verdict-settings.ts";
import { stampAndHarness } from "../../commands-dispatch/verdict-stamp.ts";
import {
  cleanRef,
  contextMismatch,
  observedIdentity,
  requireAttempt,
} from "../../commands-dispatch/verdict-state.ts";
import { deferNow, handled, type CommandResult } from "../shared/result.ts";
import {
  buildDispatchInvalidates,
  checkRetroEntries,
  finalSlot,
  isThreadId,
  precheckDispatchGate,
  pythonRegex,
  watchGatesIndex,
} from "./dispatch-selection-deps.ts";

export { runKey } from "../shared/run-id.ts";

export const THREAD_HARNESS = pythonRegex(String.raw`^[a-z0-9][a-z0-9._-]*\Z`);
export const OWNER_RE = pythonRegex(String.raw`^(?:(no)|yes\s*:\s*(\S.*))\Z`, "i");
export const WORK_TYPE = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]*\Z`);
export const LAUNCH_KEY = pythonRegex(String.raw`^launch-[0-9a-f]{32}\Z`);
export const PLAIN_RUN_ID = pythonRegex(String.raw`^[A-Za-z0-9._:/-]+\Z`);
export const SUSPICIOUS_REPO = pythonRegex(
  String.raw`[/\\]|^\.|^t3-[a-f0-9]{6,}$|^wt(?:-|$)|-[a-f0-9]{8,}$`,
  "i",
);

export type PreparedSelection = {
  run: string;
  accepted: Accepted;
  plan: VerdictPlan;
  invalidates: ReturnType<typeof buildDispatchInvalidates>;
  env: DispatchEnv & { env: Readonly<Record<string, string | undefined>> };
};

/**
 * Verifies `item --dispatch --thread --thread-harness --selection --observed` against the ledger
 * receipt using the existing read-only dispatch-check helpers. Defers on any mismatch, missing
 * setting, scope issue, retro reservation, or unported case so Python handles it with zero writes.
 */
function deferOnOtherWorker(bound: { worker?: unknown } | undefined, thread: string): void {
  if (typeof bound?.worker === "string" && bound.worker !== "" && bound.worker !== thread)
    deferNow("bound receipt carries a different worker");
}

function countBoundSelects(found: Accepted, selection: string): number {
  let count = 0;
  for (const entry of found.view.entries) {
    if (
      entry.row.run_id === selection &&
      entry.row.event === "select" &&
      Object.hasOwn(entry.row, "worker_run")
    )
      count++;
  }
  return count;
}

function deferOnBoundWorkerMismatch(
  bound: Readonly<Record<string, unknown>> | undefined,
  thread: string,
): void {
  if (bound === undefined) return;
  const worker = Object.hasOwn(bound, "worker") ? bound.worker : undefined;
  if (thread !== "" && worker !== undefined && worker !== null && worker !== thread)
    deferNow("bound receipt carries a different worker");
}

function verifyReceiptBeforeStdin(
  found: Accepted,
  item: string,
  selection: string,
  thread: string,
  workerRun: string | undefined,
  dEnv: DispatchEnv,
): void {
  if (found.view.malformed !== 0) deferNow("ledger line needs Python");
  if (countBoundSelects(found, selection) > 1) deferNow("multiple bindings for selection");
  if (shorthandScope(item, found, dEnv).status !== "allow")
    deferNow("selection scope needs Python");
  if (typeof found.row.repo !== "string") deferNow("receipt repository");
  const repo = found.row.repo;
  const refKey = cleanRef(item);
  if (
    found.bound !== undefined &&
    (found.bound.row.ref !== refKey || found.bound.row.repo !== repo)
  )
    deferNow("receipt already bound");
  if (found.row.ref !== null && found.row.ref !== "" && found.row.ref !== refKey)
    deferNow("the receipt names another ref");
  if (workerRun !== undefined && !isRunId(workerRun)) deferNow("worker run");
  deferOnBoundWorkerMismatch(found.bound?.row, thread);
  if (!isThreadId(thread)) deferNow("selection settings need Python");
  if (item.length > 160) deferNow("an advisory would shorten the ref");
  if (found.row.role === "implementer")
    checkRetroEntries(found.view.entries, found.view.real, repo, item, found.assets);
  watchGatesIndex(found.journal, found.view.real, { gate: "dispatch-check", repo, ref: item });
  precheckDispatchGate(found.view.real, repo, item);
}

function readReceiptAndObserved(
  args: ReturnType<typeof readArgs>,
  input: Parameters<typeof readReceipt>[0],
  prepared: Parameters<typeof readReceipt>[1],
  assets: Parameters<typeof readReceipt>[2],
  journal: Parameters<typeof readReceipt>[3],
  dEnv: DispatchEnv,
  item: string,
  selection: string,
  thread: string,
  workerRun: string | undefined,
  observed: string,
): { found: Accepted; file: ReturnType<typeof normalizeObserved> } {
  if (observed === "-") {
    // Match Python's dispatch_check_cmd -> _check_receipt_dispatch -> _dispatch_observed order
    // before reading stdin so `--observed -` never drains a shared fd or blocks on an open FIFO.
    const found = readReceipt(input, prepared, assets, journal, dEnv, false);
    if (typeof found === "string" || found.row.role === "orchestrator")
      deferNow("selection check needs Python");
    verifyReceiptBeforeStdin(found, item, selection, thread, workerRun, dEnv);
    return { found, file: normalizeObserved(args, dEnv, assets, prepared.assetsPath) };
  }
  // Preserve BASE order for `--observed FILE`: validate observation before receipt/retro checks.
  const file = normalizeObserved(args, dEnv, assets, prepared.assetsPath);
  const found = readReceipt(input, prepared, assets, journal, dEnv, false);
  if (typeof found === "string" || found.row.role === "orchestrator")
    deferNow("selection check needs Python");
  if (shorthandScope(item, found, dEnv).status !== "allow")
    deferNow("selection scope needs Python");
  return { found, file };
}

function checkObservedIdentity(
  file: ReturnType<typeof normalizeObserved>,
  checked: ReturnType<typeof requireAttempt>,
  found: Accepted,
  thread: string,
): CommandResult | undefined {
  deferOnOtherWorker(checked.bound, thread);
  if (file?.worker !== undefined && file.worker !== thread)
    return handled(1, ["action: use an observation for the recorded worker and run"]);
  const idCheck = observedIdentity(file, checked.run, checked.bound, found);
  if (idCheck.refusal !== undefined) return handled(1, ["action: " + idCheck.refusal]);
  if (idCheck.adopted !== undefined) deferNow("adopted turn needs Python");
  return undefined;
}

function checkFileGuards(
  found: Accepted,
  checked: ReturnType<typeof requireAttempt>,
  assets: Parameters<typeof readReceipt>[2],
  journal: Parameters<typeof readReceipt>[3],
): void {
  if (checked.subject.ref.length > 160) deferNow("an advisory would shorten the ref");
  if (found.view.malformed !== 0) deferNow("ledger line needs Python");
  if (checked.role === "implementer")
    checkRetroEntries(
      found.view.entries,
      found.view.real,
      checked.subject.repo,
      checked.subject.ref,
      assets,
    );
  watchGatesIndex(journal, found.view.real, {
    gate: "dispatch-check",
    repo: checked.subject.repo,
    ref: checked.subject.ref,
  });
  precheckDispatchGate(found.view.real, checked.subject.repo, checked.subject.ref);
}

export function checkSelectionDispatch(
  env: DispatchEnv & { env: Readonly<Record<string, string | undefined>> },
  item: string,
  thread: string,
  threadHarness: string,
  selection: string,
  observed: string,
  nowFlag: string | undefined,
  workerRun?: string,
): PreparedSelection | CommandResult {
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
  const dEnv = {
    cwd: env.cwd,
    assetsPath: env.assetsPath,
    repoRoot: env.repoRoot,
    env: env.env,
    ...(env.lockBudget === undefined ? {} : { lockBudget: env.lockBudget }),
  };
  const input = { ref: item, selection, ledger: undefined, now: nowFlag };
  const prepared = prepareReceiptInput(input, dEnv);
  const journal = openDispatchJournal(prepared, dEnv, observed === "-" ? undefined : observed);
  const assets = receiptAssets(dEnv, prepared.assetsPath);
  const { found, file } = readReceiptAndObserved(
    args,
    input,
    prepared,
    assets,
    journal,
    dEnv,
    item,
    selection,
    thread,
    workerRun,
    observed,
  );
  const checked = requireAttempt(args, found, dEnv);
  const identityError = checkObservedIdentity(file, checked, found, thread);
  if (identityError !== undefined) return identityError;
  if (contextMismatch(args, found.row) !== undefined) deferNow("selection context mismatch");
  const { now, harness, aliasHarness } = stampAndHarness(
    args,
    env.env,
    env.cwd,
    prepared.assetsPath,
  );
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
  if (observed !== "-") checkFileGuards(found, checked, assets, journal);
  const { slot } = finalSlot(args, checked.run, found, dEnv, checked.ancestryTip);
  const invalidates = buildDispatchInvalidates(
    assets,
    found.row,
    checked.subject.repo,
    checked.subject.ref,
    [found.row.run_id, checked.run, checked.bound?.workerRun],
    [],
  );
  const plan: VerdictPlan = {
    role: checked.role,
    now,
    subject: checked.subject,
    receipt: checked.receipt,
    settings,
    run: checked.run,
    worker: thread,
    harness,
    shadow: undefined,
    slot,
    ...(checked.bound === undefined ? {} : { bound: checked.bound }),
  };
  return { run: checked.run, accepted: found, plan, invalidates, env: dEnv };
}
