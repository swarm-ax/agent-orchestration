// Gate-state precheck and post-commit orchestration for `followups --done/--rekey` (#618 A5).
import { lstatSync } from "node:fs";

import { preference } from "../../core/assets.ts";
import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { PyOSError } from "../landing/forge/errors.ts";
import { checkStorage, oddStorageText, rotateAt, STORAGE_KEYS } from "../ledger/log-assets.ts";
import {
  AppendFailed,
  appendLine,
  hostLine,
  ledgerPath,
  prepareHostId,
  rolledUp,
  ROTATE_BYTES,
} from "../ledger/store.ts";
import { skillVersion } from "../ops/usage-store.ts";
import { deferralReason, deferNow } from "../shared/result.ts";
import {
  gateFollowup,
  isEnoent,
  parsedLine,
  statPlainIndex,
  updateGateIndexFile,
  type PyJson,
  type PyObject,
} from "./followups-gate-io.ts";

type Env = Readonly<Record<string, string | undefined>>;
const VERSION_RE = pythonRegex(String.raw`^(?:[0-9]+\.[0-9]+\.[0-9]+|unknown)\Z`);
const HASH_BEFORE = pythonRegex(String.raw`^[^\n]*#[^\n]*rotate_bytes`, "m");
const GATE_KEYS = ["ref", "kind", "needs", "after", "on_recovery", "fail_on_low"] as const;
const GATE_WARN =
  "note: gate telemetry could not be recorded; restore the local ledger and gate index";
const READ_ONLY_LEDGER = new Set(
  "usage_enabled,usage_source_bytes,usage_max_rows,repo_aliases,retention_enabled,retention_days,daily_min_baseline_rows,daily_min_ratio,daily_timezone,friction_default_category,friction_default_severity,quota_sample_min_minutes".split(
    ",",
  ),
);

function yamlToPy(v: YamlValue | undefined): PyJson {
  if (v === undefined || v === null) return null;
  if (typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(yamlToPy);
  return new Map([...v].map(([k, item]): [string, PyJson] => [k, yamlToPy(item)]));
}
const toGatePy = (e: YamlMap): PyObject =>
  new Map(GATE_KEYS.map((k): [string, PyJson] => [k, yamlToPy(e.get(k))]));

function checkGateStorage(assetsText: string, assets: YamlMap, env: Env): number {
  if (!["", "0", "1"].includes(env.AO_LEDGER_INDEX ?? "")) deferNow("AO_LEDGER_INDEX is invalid");
  const hs = assets.get("harnesses");
  if (hs instanceof Map)
    for (const s of hs.values()) {
      const own = s instanceof Map ? s.get("preferences") : undefined;
      if (own instanceof Map && own.has("ledger")) deferNow("harness ledger preferences");
    }
  const ledger = preference(assets, "ledger");
  if (ledger === undefined) return ROTATE_BYTES;
  if (!(ledger instanceof Map)) deferNow("preferences.ledger is not a mapping");
  for (const key of ledger.keys())
    if (!READ_ONLY_LEDGER.has(key) && !STORAGE_KEYS.includes(key))
      deferNow(`ledger.${key} needs Python`);
  if (oddStorageText(assetsText) || HASH_BEFORE.test(assetsText))
    deferNow("assets need Python to read");
  checkStorage(assets);
  return rotateAt(assets);
}

export function precheckGateUpdate(
  ledger: string,
  assetsText: string,
  assets: YamlMap,
  affected: readonly YamlMap[],
  env: Env,
): number | undefined {
  if (affected.length === 0 || !statPlainIndex(`${ledger}.gates.json`, deferNow)) return undefined;
  for (const entry of affected) gateFollowup(toGatePy(entry));
  const rotateLimit = checkGateStorage(assetsText, assets, env);
  if (!VERSION_RE.test(skillVersion())) deferNow("the skill version needs Python");
  prepareHostId(env);
  try {
    const real = ledgerPath(ledger, true);
    const size = lstatSync(real, { throwIfNoEntry: false })?.size ?? 0;
    if (rotateLimit > 0 && size >= rotateLimit && rolledUp(real))
      deferNow("rotated ledger segments");
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }
  return rotateLimit;
}

export function clearGateFollowups(
  ledger: string,
  affected: readonly YamlMap[],
  nowIso: string,
  reason: "resolved-followups-done" | "resolved-association",
  env: Env,
  rotateLimit: number,
  lines: string[],
): void {
  if (affected.length === 0) return;
  const version = skillVersion();
  const append = (row: Record<string, string>): void => {
    try {
      const ev = new Map<string, PyJson>();
      for (const [k, v] of Object.entries(row)) ev.set(k, v);
      const line = hostLine(env, (id) =>
        parsedLine(ev, { host: id, key: crypto.randomUUID().replaceAll("-", ""), version }),
      );
      appendLine(ledgerPath(ledger, true), line, true, undefined, undefined, rotateLimit);
    } catch (err) {
      if (err instanceof AppendFailed) throw err;
      if (deferralReason(err) !== undefined)
        throw new AppendFailed((err as Error).message, { cause: err });
      throw err;
    }
  };
  const fail = (msg: string): never => {
    throw new AppendFailed(msg);
  };
  try {
    const cleared = affected.map((e) => gateFollowup(toGatePy(e)));
    updateGateIndexFile(`${ledger}.gates.json`, cleared, reason, nowIso, append, fail, lines);
  } catch (err) {
    if (
      err instanceof AppendFailed ||
      err instanceof PyOSError ||
      typeof (err as NodeJS.ErrnoException).errno === "number"
    )
      lines.push(GATE_WARN);
    else throw err;
  }
}
