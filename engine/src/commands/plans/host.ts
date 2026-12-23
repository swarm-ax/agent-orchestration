import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { loadAssets, preference } from "../../core/assets.ts";
import { loadPolicy, type PolicyFile } from "../../core/policy.ts";
import type { YamlMap } from "../../core/yaml.ts";
import {
  casefold,
  defaultStatePrefixes,
  fold,
  type StatePrefixes,
} from "../../plan-catalog/states.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent, requireNoAssetsOrLedger } from "../shared/sandbox.ts";
import type { PlansEnv } from "./plan-file.ts";
import { validPrefixes } from "./state-prefixes.ts";

/** The settings of a host that has an assets file: what `_board_options` gives the plan commands. */
export type Host = {
  /** `board.state_prefixes` merged over the defaults, as written (the JSON of `item ready --json`). */
  readonly prefixes: StatePrefixes;
  /** The same lists casefolded, for `_state_kind`. */
  readonly folded: StatePrefixes;
  /** Whether an assets file exists (the plans directory beside it may hold other plans). */
  readonly assets: boolean;
  /** Whether a ledger (active, rotated or its gate index) sits beside the assets (done-transitions read it for the retro advisory). */
  readonly ledger: boolean;
};

const HARNESS = ["T3CODE_THREAD_ID", "CODEX_THREAD_ID", "AGENT_ORCHESTRATION_HARNESS"];

function readAssets(path: string): YamlMap {
  if (!lstatSync(path).isFile()) return deferNow("assets file is a link or special file");
  const bytes = readFileSync(path);
  // ASCII only: the two YAML readers type Unicode digits and spaces differently, and plans are written in Latin-1.
  if (
    bytes.some(
      (byte) => byte >= 0x80 || (byte < 0x20 && byte !== 0x0a && byte !== 0x09 && byte !== 0x0d),
    )
  )
    deferNow("assets hold bytes beyond plain ASCII text");
  const loaded = loadAssets(path, () => bytes);
  if (!loaded.ok) return deferNow("assets unreadable or not a mapping");
  return loaded.assets;
}

function checkAssets(assets: YamlMap, env: PlansEnv): StatePrefixes {
  if (assets.has("harnesses")) deferNow("assets define harness overlays");
  const providers = assets.get("providers");
  if (Array.isArray(providers)) {
    const ids = providers.map((p) => (p instanceof Map ? p.get("id") : undefined));
    const named = ids.map((id) => (typeof id === "string" ? casefold(id) : id));
    if (new Set(named).size !== named.length) deferNow("providers repeat an ID");
  }
  if (HARNESS.some((name) => env.env[name] !== undefined)) deferNow("harness thread env present");
  const state = preference(assets, "plans.state");
  if (state !== undefined && state !== "markdown") deferNow("plans.state is not markdown");
  const chars = preference(assets, "board.thread_id_max_chars");
  if (chars !== undefined && chars !== 200)
    deferNow("board.thread_id_max_chars is not the default");
  return validPrefixes(preference(assets, "board.state_prefixes")) ?? defaultStatePrefixes;
}

export function checkPolicy(env: PlansEnv): void {
  const read = (file: PolicyFile): Uint8Array | undefined => {
    const path = join(env.repoRoot, file);
    if (isAbsent(path)) return undefined;
    if (!lstatSync(path).isFile()) return deferNow("repository policy is not a plain file");
    return readFileSync(path);
  };
  const policy = loadPolicy(env.repoRoot, read);
  if (policy.errors.length > 0) deferNow("repository policy has errors");
  if (policy.fields.has("Board")) deferNow("repository policy overrides Board options");
}

/** Any `ledger.jsonl*` beside the assets file: the active ledger, its rotated archives or its gate index. */
function hasLedger(dir: string): boolean {
  return !isAbsent(dir) && readdirSync(dir).some((name) => name.startsWith("ledger.jsonl"));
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
  const ledger = present && hasLedger(dirname(assets));
  return { prefixes, folded: fold(prefixes), assets: present, ledger };
}
