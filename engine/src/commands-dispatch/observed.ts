// Observations whose normalized settings can use the existing verified receipt path.
// What Python refuses about a file is kept as `problem`: it prints it only after its other holds.
import { existsSync } from "node:fs";

import type { PyJson, PyObject } from "../commands/landing/forge/py-json.ts";
import type { YamlMap } from "../core/entry.ts";
import { openThread } from "../host/thread.ts";
import { inputJson } from "./observed-input.ts";
import { dispatchObservation, setting } from "./observed-payload.ts";
import { isAscii, isPrintable, pyStrip } from "./pycompat.ts";
import { type Accepted, decodedRun, isRunId } from "./receipt-lookup.ts";
import { deferNow, type DispatchEnv, flagValue, type readArgs } from "./result.ts";
import { type FileObservation, readDispatchCatalog } from "./verdict-settings.ts";

export { observedFile } from "./observed-input.ts";

type Args = ReturnType<typeof readArgs>;
/** A receipt replay, its first binding, or an expected check with or without a final claim. */
export type ObservedUse = "bound" | "first" | "direct" | "direct-final";

const settingsFlags = ["--provider", "--model", "--effort", "--service-tier", "--executed-model"];
const settingsKeys = ["provider", "model", "effort", "service_tier", "executed_model"];
const EXCLUSIVE = "pass --observed FILE|- or the observed setting flags";
const UNREADABLE = "pass a readable JSON object with --observed FILE or --observed -";
const NOT_OBJECT = "pass one JSON object with the worker's observed settings";
const MISSING_TURN = "pass the worker turn ID in --observed or with --worker-run";

function text(value: PyJson | undefined): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !isAscii(value) || !isPrintable(value))
    deferNow("observed settings need Python: value text");
  return value;
}

function payload(args: Args, file: string, env: DispatchEnv): PyObject | string {
  if (settingsFlags.some((name) => args.flags.has(name))) return EXCLUSIVE;
  const read = inputJson(file, env);
  if (read === undefined) return UNREADABLE;
  return read.value instanceof Map ? read.value : NOT_OBJECT;
}

/** `_checked_observation` without a receipt: only a given turn is compared with the observed one. */
function directTurn(supplied: string, run: string | undefined): string | undefined {
  if (run === undefined || run === "") return undefined;
  if (!isRunId(run)) deferNow("observed binding needs Python");
  if (run === supplied) return undefined;
  if (decodedRun(run) === supplied) deferNow("observed binding needs Python");
  return `use an observation for the recorded worker and run or pass --worker-run=${run}`;
}

/** The turn a check without a receipt records: Python leaves out a malformed one, unrefused. */
export function recordedTurn(args: Args): string {
  const supplied = flagValue(args, "--worker-run") ?? "";
  return isAscii(supplied) && isRunId(supplied) ? supplied : "";
}

function receiptBinding(args: Args, seen: PyObject) {
  const run = text(seen.get("run"));
  const supplied = flagValue(args, "--worker-run");
  if ((run !== undefined && !isRunId(run)) || (supplied !== undefined && !isRunId(supplied)))
    deferNow("observed binding needs Python");
  const thread = text(seen.get("worker"));
  const worker = thread === "" ? undefined : thread;
  return { run, supplied, worker };
}

function observationTurn(
  args: Args,
  seen: PyObject,
  use: ObservedUse,
): ReturnType<typeof receiptBinding> | string {
  switch (use) {
    case "first":
    case "bound":
      return receiptBinding(args, seen);
    case "direct":
    case "direct-final": {
      const hint = flagValue(args, "--worker-run") ?? "";
      const seenRun = hint === "" ? undefined : text(seen.get("run"));
      if (use === "direct-final" && (seenRun === "" || seenRun?.includes("%") === true))
        deferNow("observed final review turn needs Python");
      return (
        directTurn(hint, seenRun) ?? {
          run: use === "direct-final" ? seenRun : undefined,
          supplied: undefined,
          worker: undefined,
        }
      );
    }
  }
}

function observingHarness(args: Args, env: DispatchEnv, path: string): string | undefined {
  const vars = env.env ?? deferNow("observed settings need Python: no environment");
  const named = flagValue(args, "--harness") ?? vars.AGENT_ORCHESTRATION_HARNESS;
  if (named !== undefined && (pyStrip(named) !== named || !isRunId(named)))
    deferNow("observed settings need Python: harness name");
  return named ?? openThread({ env: vars, cwd: env.cwd, assetsPath: path }).harness;
}

/** Leaves nothing observed, so that only the holds Python checks first can answer before it. */
function refused(args: Args, catalog: FileObservation["catalog"], problem: string) {
  for (const name of settingsFlags) args.flags.delete(name);
  if (!args.flags.has("--worker-run")) args.flags.set("--worker-run", "unobserved");
  return {
    worker: undefined,
    catalog,
    run: undefined,
    supplied: undefined,
    relaxed: false,
    problem,
  };
}

/** Rewrite a supported observation into equivalent settings for the existing verdict. */
export function normalizeObserved(
  args: Args,
  env: DispatchEnv,
  assets: YamlMap,
  path: string,
  use: ObservedUse = "bound",
): FileObservation | undefined {
  const file = flagValue(args, "--observed");
  if (file === undefined) return undefined;
  const harness = observingHarness(args, env, path);
  const catalog = readDispatchCatalog(args, env.cwd, path);
  const raw = payload(args, file, env);
  if (typeof raw === "string") return refused(args, catalog, raw);
  const { settings: seen, implicitDefaultTier } = dispatchObservation(
    harness,
    raw,
    assets,
    catalog,
  );
  const values = settingsKeys.map((key) => setting(seen.get(key)));
  const turn = observationTurn(args, seen, use);
  if (typeof turn === "string") return refused(args, catalog, turn);
  const { run, supplied, worker } = turn;
  const [provider, model, effort, tier, executed] = values;
  const omitWorker = worker !== undefined && !isRunId(worker);
  const partial = [provider, model ?? executed, effort, tier].includes(undefined);
  // The advisory of an incomplete observation repeats the worker as written.
  if (omitWorker && (use === "bound" || partial)) deferNow("observed binding needs Python");
  if (use !== "direct-final" && run !== undefined) args.flags.set("--worker-run", run);
  settingsFlags.forEach((key, index) => {
    const value = values[index];
    if (value !== undefined) args.flags.set(key, value);
  });
  const relaxed = omitWorker || [provider, model, effort].includes(undefined);
  const rawWorker = seen.get("worker");
  return {
    worker: omitWorker ? undefined : worker,
    rawWorker: typeof rawWorker === "string" && rawWorker !== "" ? rawWorker : undefined,
    implicitDefaultTier,
    catalog,
    run,
    supplied,
    relaxed,
  };
}

function isFinalReviewReceipt(found: Accepted): boolean {
  const { role, base, head } = found.row;
  return (
    role === "reviewer" &&
    typeof base === "string" &&
    base !== "" &&
    typeof head === "string" &&
    head !== ""
  );
}

export function requireBinding(
  args: Args,
  found: Accepted,
  file: FileObservation | undefined,
  inferred: boolean,
): void {
  if (!existsSync(found.view.real)) deferNow("no active ledger");
  if (file?.problem !== undefined) {
    if (args.flags.has("--final-review") || isFinalReviewReceipt(found))
      deferNow("observed settings need Python: a final review");
    return;
  }
  if (file?.relaxed === true && found.selectCount !== 0) deferNow("observed binding needs Python");
  if (
    inferred &&
    file?.run === undefined &&
    found.bound === undefined &&
    !isFinalReviewReceipt(found)
  ) {
    if (file === undefined || found.selectCount !== 0) deferNow("observed binding needs Python");
    // Resumed checks compare before demanding a turn. Only a non-mismatch needs to bind.
    if (!args.flags.has("--resumed")) {
      file.problem = MISSING_TURN;
      args.flags.set("--worker-run", "unobserved");
    }
  }
}
