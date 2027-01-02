import { dirname, join, resolve } from "node:path";

import { logAssets } from "../commands/ledger/log-assets.ts";
import { located, named } from "../commands/ledger/reader.ts";
import { openAssets } from "../host/assets.ts";
import { openCatalog } from "../host/catalog.ts";
import { text, type Flags } from "./argv.ts";
import { modelEvents, utcIso, utcStamp } from "./history-model-events.ts";
import { modelStrata } from "./history-model-strata.ts";
import { climbs, isAbsent, requireEmptySandbox } from "./sandbox.ts";
import {
  deferNow,
  guarded,
  handled,
  refuse,
  type LedgerCommandResult,
  type LedgerEnv,
} from "./types.ts";

const BESIDE_MODELS =
  "--all --check --context --gates --since --quality-events --no-quality-events".split(" ");
const fail = (_kind: unknown, reason: string): never => deferNow(reason);

function checkModelInputs(input: LedgerEnv & { env: NonNullable<LedgerEnv["env"]> }): void {
  const path = resolve(input.cwd, input.assetsPath);
  if (!isAbsent(path)) {
    openAssets(input);
    logAssets(input.cwd, input.assetsPath, input.env, true);
  }
  const local = join(dirname(path), "catalog.local.yaml");
  const info = named(local, fail);
  if (info !== undefined && !info.isFile()) deferNow("local catalog is not a plain file");
  const models = openCatalog(input).get("models");
  if (
    !Array.isArray(models) ||
    models.some((model) => !(model instanceof Map) || typeof model.get("id") !== "string")
  )
    deferNow("catalog model spelling needs Python");
}

/**
 * The ledger whose strata are printed natively. Pinned `--now` is left to Python for strata
 * views; without caches the event view keeps its own refusals.
 */
function strataLedger(flags: Flags, ledger: string, cache: boolean): string | undefined {
  const plain = [...flags.keys()].every((flag) =>
    ["--models", "--assets", "--role", "--json"].includes(flag),
  );
  const real = cache && plain ? located(ledger, fail) : undefined;
  return real !== undefined && named(real, fail) !== undefined ? real : undefined;
}

export function modelViewNoPythonLines(reason: string, board: boolean): string[] {
  const command = board ? "board --models" : "history --models";
  return [
    `${command} unavailable without Python (${reason}; deferred to #533 post-PR-5b)`,
    "action: use history --compare or history --calibration --check until #533 ports model views",
  ];
}

export function modelView(flags: Flags, defaults: LedgerEnv, board = false): LedgerCommandResult {
  const result = guarded(() => runModelView(flags, defaults, board));
  if (
    defaults.env?.AO_ALLOW_PYTHON === "0" &&
    result.status === "defer" &&
    !result.reason.startsWith("handler failed:")
  )
    return handled(1, modelViewNoPythonLines(result.reason, board));
  return result;
}

function runModelView(flags: Flags, defaults: LedgerEnv, board = false): LedgerCommandResult {
  const input = { ...defaults, assetsPath: text(flags, "--assets") || defaults.assetsPath };
  const { cwd, assetsPath, env } = input;
  if (
    assetsPath.trim() === "" ||
    climbs(assetsPath) ||
    assetsPath.endsWith("/") ||
    assetsPath.startsWith("~") ||
    assetsPath.startsWith("//")
  )
    deferNow("assets path needs Python");
  if (BESIDE_MODELS.some((name) => flags.has(name))) deferNow("this models view needs Python");
  const json = flags.has("--json");
  const nowMs = Date.now();
  const asOf = flags.has("--now")
    ? utcStamp(text(flags, "--now"))
    : json
      ? utcIso(nowMs)
      : undefined;
  const role = text(flags, "--role");
  if (role !== "" && role !== "implementer") {
    if (json) deferNow("JSON refusals are Python's");
    refuse("use --role implementer with --models; use history --by model,effort for other roles");
  }
  const path = resolve(cwd, assetsPath);
  let events: string[] = [];
  if (env === undefined) {
    requireEmptySandbox(input);
    if (!isAbsent(join(dirname(path), "catalog.local.yaml")))
      deferNow("a local catalog needs Python");
  } else {
    checkModelInputs({ ...input, env });
    const ledger = join(dirname(path), "ledger.jsonl");
    const cache = env.AO_LEDGER_CACHE !== "0";
    const real = strataLedger(flags, ledger, cache);
    if (real !== undefined)
      return handled(0, modelStrata({ ...input, env }, real, board, json, asOf, nowMs * 1000));
    events = modelEvents(ledger, cache, asOf);
  }
  return handled(
    0,
    json
      ? [
          `{"schema": 1, "as_of": "${asOf}", "global_e_value": 1.0, "strata": [], "empty_strata": [], "events": [${events.join(", ")}]}`,
        ]
      : [],
  );
}
