import { dirname, join, resolve } from "node:path";

import { flagStamp } from "../commands/ledger/clock.ts";
import { logAssets } from "../commands/ledger/log-assets.ts";
import { archivesOf, ledgerLines, located, named } from "../commands/ledger/reader.ts";
import { openAssets } from "../host/assets.ts";
import { openCatalog } from "../host/catalog.ts";
import { parseEntryLine, retention } from "../host/ledger.ts";
import { text, type Flags } from "./argv.ts";
import { climbs, isAbsent, requireEmptySandbox } from "./sandbox.ts";
import { deferNow, handled, refuse, type LedgerCommandResult, type LedgerEnv } from "./types.ts";

const BESIDE_MODELS =
  "--all --check --context --gates --since --quality-events --no-quality-events".split(" ");
const MODEL_EVENTS = new Set([
  "model-open",
  "model-rollback",
  "model-drift",
  "capability-quarantine",
  "effort-promotion",
]);
const NO_EVIDENCE = new Set(["gate", "filing", "retro-upstream"]);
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

function modelEvents(path: string, cacheEnabled: boolean, asOf: string | undefined): string[] {
  const real = located(path, fail);
  if (real === undefined) return [];
  if (cacheEnabled) {
    // Even an empty active segment causes Python to persist a reader summary.
    if (
      named(real, fail) !== undefined ||
      archivesOf(real).length > 0 ||
      [".model-views-cache.json", ".model-rows-cache.json", ".backlog-cache.json"].some(
        (suffix) => !isAbsent(real + suffix),
      )
    )
      deferNow("model caches need Python");
    return [];
  }

  const events = new Set<string>();
  const keep = retention();
  for (const { text: line } of ledgerLines(real, { stable: true })) {
    const row = parseEntryLine(line, true);
    if (row === undefined) continue;
    const kind = row.event;
    if (typeof kind === "string" && NO_EVIDENCE.has(kind)) continue;
    if (typeof kind !== "string" || !MODEL_EVENTS.has(kind))
      deferNow("model evidence needs Python");
    if (typeof row.ts !== "string") deferNow("timestamp value needs Python");
    const ts = utcStamp(row.ts);
    // Text with empty strata prints no events. JSON uses an explicit cutoff.
    if (asOf === undefined || ts > asOf) continue;
    const model = typeof row.model === "string" ? row.model : "";
    // Lexical comparison of ASCII strings matches Python's tuple order.
    if (Array.from(model).some((char) => char < " " || char > "~"))
      deferNow("model spelling needs Python");
    const key = [ts, kind, model].join("\0");
    if (!events.has(key)) keep(key.length);
    events.add(key);
  }
  return [...events]
    .sort()
    .reverse()
    .map((key) => {
      const [ts, kind, model] = key.split("\0");
      return `{"ts": ${JSON.stringify(ts)}, "kind": ${JSON.stringify(kind)}, "model": ${JSON.stringify(model)}}`;
    });
}

function utcStamp(value: string): string {
  const stamp = new Date(flagStamp(value));
  if (stamp.getUTCFullYear() >= 9999) deferNow("year out of range");
  return stamp.toISOString().slice(0, 19) + "+00:00";
}

export function modelView(flags: Flags, defaults: LedgerEnv): LedgerCommandResult {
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
  const asOf = flags.has("--now") ? utcStamp(text(flags, "--now")) : undefined;
  const json = flags.has("--json");
  const role = text(flags, "--role");
  if (role !== "" && role !== "implementer") {
    if (json) deferNow("JSON refusals are Python's");
    refuse("use --role implementer with --models; use history --by model,effort for other roles");
  }
  if (json && asOf === undefined) deferNow("wall clock stamp");
  const path = resolve(cwd, assetsPath);
  let events: string[] = [];
  if (env === undefined) {
    requireEmptySandbox(input);
    if (!isAbsent(join(dirname(path), "catalog.local.yaml")))
      deferNow("a local catalog needs Python");
  } else {
    checkModelInputs({ ...input, env });
    events = modelEvents(join(dirname(path), "ledger.jsonl"), env.AO_LEDGER_CACHE !== "0", asOf);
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
