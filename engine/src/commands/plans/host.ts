import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { loadAssets, preference } from "../../core/assets.ts";
import { loadPolicy, type PolicyFile } from "../../core/policy.ts";
import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { defaultStatePrefixes, fold, type StatePrefixes } from "../../plan-catalog/states.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent, requireNoAssetsOrLedger } from "../shared/sandbox.ts";
import type { PlansEnv } from "./plan-file.ts";

/** The settings of a host that has an assets file: what `_board_options` gives the plan commands. */
export type Host = {
  /** `board.state_prefixes` merged over the defaults, as written (the JSON of `item ready --json`). */
  readonly prefixes: StatePrefixes;
  /** The same lists casefolded, for `_state_kind`. */
  readonly folded: StatePrefixes;
  /** Whether an assets file exists (the plans directory beside it may hold other plans). */
  readonly assets: boolean;
};

const ALNUM = pythonRegex(String.raw`^[\p{L}\p{N}]`);
const TRIMMED = pythonRegex(String.raw`^\S(?:.*\S)?\Z`);
const HARNESS = ["T3CODE_THREAD_ID", "CODEX_THREAD_ID", "AGENT_ORCHESTRATION_HARNESS"];

/** `valid_state_prefixes`: known groups, non-empty lists of trimmed printable words, no word twice. */
function validPrefixes(value: YamlValue | undefined): StatePrefixes | undefined {
  if (!(value instanceof Map)) return undefined;
  const merged: Record<string, readonly string[]> = { ...defaultStatePrefixes };
  for (const [kind, words] of value) {
    if (!(kind in defaultStatePrefixes) || !Array.isArray(words) || words.length === 0)
      return undefined;
    const list = words.filter((word): word is string => typeof word === "string" && word !== "");
    if (list.length !== words.length || !list.every((w) => TRIMMED.test(w) && ALNUM.test(w)))
      return undefined;
    merged[kind] = list;
  }
  const all = Object.values(fold(merged)).flat();
  return new Set(all).size === all.length ? merged : undefined;
}

function readAssets(path: string): YamlMap {
  if (!lstatSync(path).isFile()) return deferNow("assets file is a link or special file");
  const loaded = loadAssets(path, (file) => readFileSync(file));
  if (!loaded.ok) return deferNow("assets unreadable or not a mapping");
  return loaded.assets;
}

function checkAssets(assets: YamlMap, env: PlansEnv): StatePrefixes {
  if (assets.has("harnesses")) deferNow("assets define harness overlays");
  const providers = assets.get("providers");
  if (Array.isArray(providers)) {
    const ids = providers.map((p) => (p instanceof Map ? p.get("id") : undefined));
    if (new Set(ids).size !== ids.length) deferNow("providers repeat an ID");
  }
  if (HARNESS.some((name) => env.env[name] !== undefined)) deferNow("harness thread env present");
  const state = preference(assets, "plans.state");
  if (state !== undefined && state !== null && state !== "markdown")
    deferNow("plans.state is not markdown");
  const chars = preference(assets, "board.thread_id_max_chars");
  if (typeof chars === "number" && Number.isInteger(chars) && chars > 0 && chars !== 200)
    deferNow("board.thread_id_max_chars is not the default");
  return validPrefixes(preference(assets, "board.state_prefixes")) ?? defaultStatePrefixes;
}

function checkPolicy(env: PlansEnv): void {
  const read = (file: PolicyFile): Uint8Array | undefined => {
    const path = join(env.repoRoot, file);
    return isAbsent(path) ? undefined : readFileSync(path);
  };
  const policy = loadPolicy(env.repoRoot, read);
  if (policy.errors.length > 0) deferNow("repository policy has errors");
  if (policy.fields.has("Board")) deferNow("repository policy overrides Board options");
}

/** `os.path.realpath(ledger) + ".gates.json"`, the ledger being `ledger.jsonl` beside the assets file. */
function gateIndexExists(assets: string): boolean {
  const dir = dirname(assets);
  if (isAbsent(dir)) return false;
  const ledger = join(realpathSync(dir), "ledger.jsonl");
  const real = isAbsent(ledger) ? ledger : realpathSync(ledger);
  return !isAbsent(`${real}.gates.json`);
}

/**
 * The sandbox the plan commands decide, widened to a host with an assets file: its `board.*` options are
 * read here, and a gate index (`<ledger>.gates.json`, which a gate pass reads under a lock) defers when
 * `gates` is set. Harness overlays, other plan state backends and policy `Board` overrides defer.
 */
export function requireHost(env: PlansEnv, opts: { policy: boolean; gates: boolean }): Host {
  const assets = resolve(env.cwd, env.assetsPath);
  let prefixes: StatePrefixes = defaultStatePrefixes;
  const present = !isAbsent(assets);
  if (present) prefixes = checkAssets(readAssets(assets), env);
  else requireNoAssetsOrLedger(assets);
  if (opts.policy) checkPolicy(env);
  if (opts.gates && gateIndexExists(assets)) deferNow("gate index present");
  return { prefixes, folded: fold(prefixes), assets: present };
}
