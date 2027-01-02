import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { loadAssets, type YamlMap } from "../core/entry.ts";
import { prepareBriefPreview, resolveLaunchParent } from "./launch-brief.ts";
import { requireBriefPaths, type BriefOptions } from "./launch-compiled.ts";
import {
  checkExplicitOutput,
  executionError,
  hasCodexHome,
  outputTarget,
  refuseExecution,
  type OutputTarget,
} from "./launch-execution.ts";
import { cleanupLaunchPayload, cleanupStaleLaunchPayloads } from "./launch-payload.ts";
import { resolveLaunchHarness } from "./launch-resolve.ts";
import { readCatalogSpec, type ParsedLaunchSpec } from "./launch-spec.ts";
import { action, deferNow, handled, type DispatchEnv, type DispatchResult } from "./result.ts";

function readSpecOrFail(
  specPath: string,
  catalogPath: string,
  cliAvailable: string | undefined,
  cliHarness: string | undefined,
  env: DispatchEnv,
  explicit: OutputTarget | undefined,
  skipCleanup: boolean,
): ParsedLaunchSpec | DispatchResult {
  const spec = readCatalogSpec(specPath, env.cwd, catalogPath, env.assetsPath, cliAvailable);
  if (!("errors" in spec)) return spec;
  const shown = spec.errors.map((e) => `error: ${e}`);
  if (shown.length > 10)
    shown.splice(10, Infinity, `\u2026 ${shown.length - 10} more (rerun with --full)`);
  const cleaned = skipCleanup
    ? []
    : explicit === undefined
      ? cleanupStaleLaunchPayloads(resolve(env.cwd, specPath), cliHarness)
      : cleanupLaunchPayload(explicit.path, explicit.display);
  return handled(1, [
    ...(explicit === undefined ? shown : cleaned),
    ...(explicit === undefined ? cleaned : shown),
    `error: ${spec.errors.length} problem(s); action: fix ${specPath} and rerun launch`,
  ]);
}

export function prepareLaunch(
  specPath: string,
  catalogPath: string,
  cliAvailable: string | undefined,
  cliHarness: string | undefined,
  env: DispatchEnv,
  options: BriefOptions,
):
  | { spec: ParsedLaunchSpec; specAbs: string; target: OutputTarget; parent?: string | null }
  | DispatchResult {
  if (specPath.includes("\0")) deferNow("path needs Python");
  const specAbs = resolve(env.cwd, specPath);
  const scheduled = options.runResume !== undefined;
  const explicit =
    options.out === undefined || scheduled
      ? undefined
      : outputTarget(specAbs, "", env.cwd, options.out);
  if (explicit !== undefined) checkExplicitOutput(explicit, env, options.ledger);
  const spec =
    options.printBrief === true
      ? prepareBriefPreview(specPath, cliHarness, env, catalogPath)
      : readSpecOrFail(specPath, catalogPath, cliAvailable, cliHarness, env, explicit, scheduled);
  if ("status" in spec) return spec;
  const { harness, isCodex } = resolveLaunchHarness(cliHarness, spec.harness);
  const target = explicit ?? outputTarget(specAbs, harness, env.cwd);
  const refusal = executionRefusal(spec.compiled, isCodex, target, options);
  if (refusal !== undefined) return refusal;
  if (spec.compiled && options.resume !== undefined) deferNow("compiled Codex resume needs Python");
  if (spec.compiled && explicit !== undefined) deferNow("compiled launch with explicit output");
  if (spec.compiled) {
    requireBriefPaths(options);
    const resolved = resolveLaunchParent(options.parent, env);
    if ("error" in resolved)
      return options.printBrief === true
        ? handled(1, [], [action(resolved.error)])
        : refuseExecution(target, resolved.error);
    return { spec, specAbs, target, parent: resolved.parent };
  }
  return { spec, specAbs, target };
}

function executionRefusal(
  compiled: boolean,
  isCodex: boolean,
  target: OutputTarget,
  options: BriefOptions,
): DispatchResult | undefined {
  const scheduled = options.runResume !== undefined;
  if (scheduled && (!isCodex || options.resume === undefined))
    return handled(1, [
      action("pass --harness codex and the original UUID to run a scheduled resume"),
    ]);
  const execution = executionError(isCodex, options);
  if (execution !== undefined) {
    return scheduled ? handled(1, [action(execution)]) : refuseExecution(target, execution);
  }
  if (scheduled) deferNow("scheduled Codex resume executes a child");
  if (options.runId !== undefined) {
    if (compiled) deferNow("compiled launch with run ID");
    return handled(1, [action("set brief_inputs in SPEC before using --print-brief or --run-id")]);
  }
  return undefined;
}

function isStaticProvider(item: unknown): boolean {
  if (!(item instanceof Map)) return false;
  const status: unknown = item.get("status");
  if (item.has("probe") || (status !== undefined && status !== "ok")) return false;
  const groups: unknown = item.get("groups");
  return (
    !Array.isArray(groups) ||
    groups.every(
      (g) => g instanceof Map && (g.get("status") === undefined || g.get("status") === "ok"),
    )
  );
}

export function staticLaunchAssets(assetsPath: string, env: DispatchEnv): YamlMap | undefined {
  if (!existsSync(assetsPath) || hasCodexHome(env)) return undefined;
  const loaded = loadAssets(
    assetsPath,
    (file) => (existsSync(file) ? readFileSync(file) : undefined),
    true,
  );
  if (!loaded.ok) return undefined;
  const approvals = loaded.assets.get("approvals");
  const providers = loaded.assets.get("providers");
  if (Array.isArray(approvals) && approvals.length > 0) return undefined;
  if (Array.isArray(providers) && !providers.every(isStaticProvider)) return undefined;
  return loaded.assets;
}
