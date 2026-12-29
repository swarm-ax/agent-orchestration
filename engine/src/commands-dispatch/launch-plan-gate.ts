// Plan path resolution, pause gating, and managed `plan-check` cleanup for `orch launch` (LN-5b1, #618).
import { lstatSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { runPlanCheck } from "../commands-plans/plan-check.ts";
import type { BriefOptions } from "./launch-compiled.ts";
import { cleanupStaleLaunchPayloads } from "./launch-payload.ts";
import type { LaunchResolveResult } from "./launch-resolve.ts";
import type { ParsedLaunchSpec } from "./launch-spec.ts";
import { planTexts, requireNoPause } from "./pause-check.ts";
import { action, deferNow, handled, type DispatchEnv, type DispatchResult } from "./result.ts";

type ResolveFailure = Exclude<LaunchResolveResult, { kind: "resolved" }>;

const PAUSE_MARKER = "<!-- orch:paused ";
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function pyRealPath(raw: string): string {
  const queue = raw.split("/");
  const resolved: string[] = [];
  let hops = 0;
  while (queue.length > 0) {
    const seg = queue.shift() ?? "";
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      resolved.pop();
      continue;
    }
    const candidate = `/${[...resolved, seg].join("/")}`;
    let st;
    try {
      st = lstatSync(candidate);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        resolved.push(seg);
        continue;
      }
      return deferNow("plan path needs Python");
    }
    if (!st.isSymbolicLink()) {
      resolved.push(seg);
      continue;
    }
    if (++hops > 40) deferNow("plan path symlink loop");
    let target: string;
    try {
      target = utf8.decode(readlinkSync(candidate, { encoding: "buffer" }));
    } catch {
      return deferNow("plan path needs Python");
    }
    if (target.includes("\0")) deferNow("plan path needs Python");
    if (target.startsWith("/")) resolved.length = 0;
    queue.unshift(...target.split("/"));
  }
  return `/${resolved.join("/")}`;
}

export function resolvePlanPath(specAbs: string, plan: string): string {
  if (
    plan.startsWith("~") ||
    plan.includes("\0") ||
    (plan.startsWith("//") && !plan.startsWith("///"))
  )
    deferNow("plan path needs Python");
  return pyRealPath(isAbsolute(plan) ? plan : `${dirname(specAbs)}/${plan}`);
}

export function checkLaunchPlan(
  planPath: string | undefined,
  spec: ParsedLaunchSpec,
  specAbs: string,
  options: BriefOptions,
  cliHarness: string | undefined,
  env: DispatchEnv,
  slug: string,
): DispatchResult | undefined {
  if (planPath !== undefined && options.printBrief === true)
    deferNow("managed brief preview needs Python");
  if (planPath !== undefined && options.resume !== undefined)
    deferNow("managed Codex resume needs Python");
  checkLaunchPause(planPath, env, options.ref ?? slug, options.resume);
  if (planPath === undefined) return undefined;
  if (options.out !== undefined) deferNow("managed launch with explicit output");
  return checkManagedPlan(planPath, spec.multiItem, specAbs, cliHarness, spec.harness, env);
}

function checkLaunchPause(
  planPath: string | undefined,
  env: DispatchEnv,
  ref: string,
  resume?: string,
): void {
  if (planPath !== undefined) {
    checkPlanPause(planPath);
    return;
  }
  const folder = join(dirname(resolve(env.cwd, env.assetsPath)), "plans");
  if (resume === undefined) {
    requireNoPause(folder, ref);
  } else if (planTexts(folder).some(({ text }) => text.includes(PAUSE_MARKER))) {
    // A paused item can name the session in its thread sidecar independently of the launch ref.
    deferNow("a plan may pause this Codex session");
  }
}

function checkPlanPause(planPath: string): void {
  let info;
  try {
    info = statSync(planPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    deferNow("plan pause state unreadable");
  }
  if (!info.isFile()) deferNow("plan pause state unreadable");
  let text: string;
  try {
    text = utf8.decode(readFileSync(planPath));
  } catch {
    deferNow("plan pause state unreadable");
  }
  if (text.includes(PAUSE_MARKER)) deferNow("plan may pause this launch");
}

function checkManagedPlan(
  planPath: string,
  multiItem: boolean,
  specAbs: string,
  cliHarness: string | undefined,
  specHarness: string,
  env: DispatchEnv,
): DispatchResult | undefined {
  const args = multiItem ? ["--multi-item", planPath] : [planPath];
  if (env.assetsPath !== "") args.push("--assets", env.assetsPath);
  const home = env.env?.HOME ?? process.env.HOME ?? "";
  const checked = runPlanCheck(args, {
    cwd: env.cwd,
    assetsPath: env.assetsPath,
    home,
    repoRoot: env.repoRoot,
    ...(env.env === undefined ? {} : { env: env.env }),
  });
  if (checked.status === "defer") deferNow(checked.reason);
  const lines = checked.stdout.endsWith("\n")
    ? checked.stdout.slice(0, -1).split("\n")
    : checked.stdout === ""
      ? []
      : checked.stdout.split("\n");
  if (checked.exitCode === 0 && (lines.at(-1)?.startsWith("action: ok; ") ?? false)) {
    return undefined;
  }
  const cleaned = cleanupStaleLaunchPayloads(specAbs, cliHarness ?? (specHarness || "t3"));
  return handled(1, [...cleaned, ...lines]);
}

export function formatResolveFailure(
  r: ResolveFailure,
  specAbs: string,
  cliHarness: string | undefined,
  specHarness: string,
): DispatchResult {
  if (r.kind === "missing-effort-key") {
    const cleaned = cleanupStaleLaunchPayloads(specAbs, cliHarness ?? (specHarness || "t3"));
    return handled(r.exitCode, [
      ...(r.errors ?? []),
      ...cleaned,
      `error: 1 problem(s); action: ${r.action}`,
    ]);
  }
  return handled(r.exitCode, [...r.preNotes, ...r.notes, ...(r.errors ?? []), action(r.action)]);
}
