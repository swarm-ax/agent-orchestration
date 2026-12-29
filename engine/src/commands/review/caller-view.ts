// What the caller's command line and harness change before a command reads anything: `_expand_available`
// (orch_cli.py) and the assets view of `_assets_at` (orch_harness.py's `HarnessAssets`).
import { resolve } from "node:path";

import { offeredPairs } from "../../commands-routing/inputs.ts";
import { guarded, handled } from "../../commands-routing/types.ts";
import { strip } from "../../core/yaml.ts";
import { effectiveAssets } from "../../host/harness-view.ts";
import { statSync } from "../../regular-file.ts";
import { effectiveHarness, harnessAliases } from "../../reviewer-selection/entry.ts";
import type { CommandResult } from "../shared/result.ts";
import { checkInlineAvailable, defer, type Env, type RoundAssets } from "./node-round-helpers.ts";

const MAX_AVAILABLE_BYTES = 1024 * 1024;
const MISSING = new Set(["ENOENT", "EACCES", "ENOTDIR"]);
/** Whether the shared reader refuses the file in its own words: a device or pipe, a file over its
 * size limit, or a path error it does not report as Python does. Python reads or names each. */
function needsPython(file: string): boolean {
  try {
    const info = statSync(file);
    return !info.isDirectory() && !(info.isFile() && info.size <= MAX_AVAILABLE_BYTES);
  } catch (error) {
    return !MISSING.has((error as NodeJS.ErrnoException).code ?? "");
  }
}

type Refused = Extract<CommandResult, { status: "handled" }>;
/** `_expand_available` on the parsed arguments: `@file` becomes its pairs, and the environment names
 * the T3 harness a capabilities file implies over a thread's own. A file Python refuses is the command's answer. */
export function expandAvailable(
  a: Record<string, unknown>,
  command: string,
  ctx: { readonly cwd: string; readonly env: Env },
): { readonly env: Env } | Refused {
  const { cwd, env } = ctx;
  const raw = a.available;
  if (typeof raw !== "string") return { env };
  if (!raw.startsWith("@")) {
    checkInlineAvailable(raw);
    return { env };
  }
  if (needsPython(resolve(cwd, raw.slice(1).trimStart())))
    return defer("--available file needs Python");
  const source = { capabilities: false };
  let pairs: string[] = [];
  const read = guarded(() => {
    pairs = offeredPairs(
      raw,
      // Without the thread variables the reader leaves the harness to the lines below.
      { cwd, assetsPath: "", repoRoot: "", env: {} },
      command,
      undefined,
      source,
    );
    return handled(0, []);
  });
  if (read.kind === "defer") return defer(read.reason);
  const { exitCode, stdout, stderr } = read;
  if (exitCode !== 0) return { status: "handled", exitCode, stdout, stderr };
  a.available = pairs.join(",");
  const { AGENT_ORCHESTRATION_HARNESS: pinned } = env;
  const chosen = effectiveHarness({ AGENT_ORCHESTRATION_HARNESS: pinned }, a.current_harness);
  if (!source.capabilities || chosen !== undefined) return { env };
  return { env: { ...env, AGENT_ORCHESTRATION_HARNESS: "t3" } };
}

/** `_assets_at` for the caller's harness: its overlay and aliases merged, without `harnesses`. As in
 * the command's start in Python, an overlay's pool allowlist also filters `a.available`. */
export function harnessView(raw: RoundAssets, env: Env, a: Record<string, unknown>): RoundAssets {
  const explicit = a.current_harness;
  const harness = effectiveHarness(env, explicit);
  if (!raw.map.has("harnesses"))
    return { ...raw, map: harnessAliases(raw.map, env, explicit), harness: harness ?? null };
  const view = effectiveAssets(raw.map, harness);
  const { assets, reviewRequirement } = view;
  if (typeof a.available === "string")
    a.available = view.offers(a.available.split(",").map(strip).filter(Boolean)).join(",");
  assets.delete("harnesses");
  const map = harnessAliases(assets, env, explicit);
  return { map, text: raw.text, harness: harness ?? null, reviewRequirement };
}
