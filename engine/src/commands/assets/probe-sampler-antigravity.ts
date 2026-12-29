import { spawnSync } from "node:child_process";
import { constants as osConstants } from "node:os";

import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { norm } from "../../reviewer-selection/text.ts";
import { deferNow } from "../shared/result.ts";
import { certainlyStarts } from "./probe-agy-launch.ts";
import { resolveAgy, type AgyCaller, type AgyPlan } from "./probe-agy.ts";
import * as sampler from "./probe-sampler-common.ts";

function windowAlias(win: string): string {
  if (win === "weekly" || win === "seven_day") return "7d";
  return win === "five_hour" ? "5h" : win;
}
const MODEL_LIST = pythonRegex(String.raw`Models within this group:\s*([^\n]+)`, "i");

function catalogNames(catalog: unknown): Map<string, string> {
  const names = new Map<string, string>();
  if (!sampler.isRecord(catalog) || !sampler.isList(catalog.models)) return names;
  for (const m of catalog.models) {
    if (!sampler.isRecord(m) || typeof m.id !== "string" || m.id === "") continue;
    const aliases: readonly unknown[] = sampler.isList(m.aliases) ? m.aliases : [];
    for (const name of [m.id, m.name, ...aliases]) {
      if (sampler.truthy(name)) names.set(norm(sampler.pyText(name)), m.id);
    }
  }
  return names;
}

function modelNames(item: sampler.ProbeConfig): string[] {
  if (sampler.isList(item.models) && item.models.length)
    return item.models.map((x) => strip(sampler.pyText(x))).filter(Boolean);
  const desc = MODEL_LIST.exec(sampler.textOr(item.description))?.[1];
  if (desc !== undefined) {
    let tail = strip(desc);
    while (tail.endsWith(".")) tail = tail.slice(0, -1);
    return tail.split(",").map(strip).filter(Boolean);
  }
  const name = strip(sampler.textOr(item.name));
  return name ? [name] : [];
}

function rawGroups(data: unknown): unknown {
  if (!sampler.isRecord(data)) return data;
  const cmd = data.command;
  const groups = sampler.isRecord(cmd) && sampler.isRecord(cmd.data) ? cmd.data.groups : undefined;
  return groups ?? (sampler.truthy(data.groups) ? data.groups : data.quotas);
}

function bucketSample(
  buckets: readonly unknown[],
  now: sampler.ProbeNow,
): sampler.ProbeRecord | undefined {
  let expired = false;
  const active: sampler.UsageWindow[] = [];
  for (const b of buckets) {
    if (!sampler.isRecord(b) || sampler.truthy(b.disabled)) continue;
    const remaining = b.remaining_fraction;
    if (typeof remaining !== "number") continue;
    const resetValue = sampler.truthy(b.reset_time) ? b.reset_time : b.resets_at;
    const reset = sampler.sampleTime(resetValue, now);
    if (Number.isNaN(reset)) continue;
    if (reset !== undefined && reset <= now.ms) {
      expired = true;
      continue;
    }
    const win = strip(sampler.textOr(b.window, "unknown")).toLowerCase();
    const used = 100 - remaining * 100;
    active.push({
      used_percent: Number.isNaN(used) ? 100 : Math.max(0, Math.min(100, used)),
      window: windowAlias(win),
      resets_at: reset === undefined ? null : sampler.utcSeconds(reset),
    });
  }
  if (active.length) return sampler.usageSample(active, now.ms);
  return expired ? sampler.resetSample() : undefined;
}

export function parseAntigravityUsage(
  data: unknown,
  now: sampler.ProbeNow,
  catalog?: unknown,
  groupFilter = "",
): sampler.ProbeSampleOutcome {
  const raw = rawGroups(data);
  if (!sampler.isList(raw)) return sampler.unverified("agy /usage JSON format unparsed");

  const groups: sampler.ProbeRecord[] = [];
  const unmatched = new Set<string>();
  const names = catalogNames(catalog);
  const filter = groupFilter.toLowerCase();
  for (const item of raw) {
    if (!sampler.isRecord(item) || !sampler.isList(item.buckets)) continue;
    const label = sampler.truthy(item.name) ? item.name : item.group;
    const name = strip(sampler.textOr(label));
    if (!name.toLowerCase().includes(filter)) continue;
    const sample = bucketSample(item.buckets, now);
    if (!sample) continue;
    const models = new Set<string>();
    for (const model of modelNames(item)) {
      const mapped = names.get(norm(model));
      if (mapped === undefined) unmatched.add(model);
      models.add(mapped ?? model);
    }
    groups.push(Object.assign({ name: name || "default", models: [...models] }, sample));
  }
  return groups.length
    ? { ok: true, result: { groups, unmatched: [...unmatched] } }
    : sampler.unverified("agy /usage JSON format unparsed");
}

type AgyRun = {
  status: number | null;
  stdout: Buffer;
  stderr: Buffer;
  signal: NodeJS.Signals | null;
  error?: unknown;
};

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function runAgy({ commands, args, options }: AgyPlan): AgyRun {
  for (const command of commands) {
    const res = spawnSync(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: options.timeout,
      killSignal: "SIGKILL",
      maxBuffer: Infinity,
    });
    // Without a pid no process started, so no request was made and the next agy may run.
    if (res.pid !== 0) {
      // Read the buffers directly to preserve their types when scriptc lowers the result.
      return {
        status: res.status,
        stdout: res.stdout,
        stderr: res.stderr,
        signal: res.signal,
        error: res.error,
      };
    }
  }
  throw new Error("no agy started");
}

function agyFailure(error: unknown): sampler.ProbeSampleOutcome {
  return sampler.isRecord(error) && error.code === "ETIMEDOUT"
    ? sampler.unverified("agy timed out; complete first sign-in in the interactive agy TUI")
    : sampler.unverified("agy invocation failed");
}

function readUsage(
  plan: AgyPlan,
  now: sampler.ProbeNow,
  catalog: unknown,
  group: string,
  run: (plan: AgyPlan) => AgyRun,
): sampler.ProbeSampleOutcome {
  let res: AgyRun;
  let stdout: string;
  try {
    res = run(plan);
    if (res.error !== undefined) return agyFailure(res.error);
    // Python decodes both streams before it reads the exit status.
    UTF8.decode(res.stderr);
    stdout = UTF8.decode(res.stdout);
  } catch {
    return sampler.unverified("agy invocation failed");
  }
  const status = res.status ?? -osConstants.signals[res.signal ?? "SIGKILL"];
  if (status !== 0 || !strip(stdout)) return sampler.unverified(`agy exited ${status}`);
  const data = sampler.readJson(stdout);
  if (data === undefined) return sampler.unverified("agy output is not JSON");
  return parseAntigravityUsage(data, now, catalog, group);
}

type AntigravityCaller = AgyCaller & {
  readonly catalog: unknown;
  readonly run?: (plan: AgyPlan) => AgyRun;
};
type PreparedAntigravity = {
  readonly installed: boolean;
  readonly effectiveKey?: string;
  readonly sample: (now: sampler.ProbeNow) => sampler.ProbeSampleOutcome;
};

/** Finds agy in the caller's context without running it. `sample` is one provider request. */
export function prepareAntigravity(
  cfg: sampler.ProbeConfig,
  caller: AntigravityCaller,
): PreparedAntigravity {
  const { cwd, env, catalog, run = runAgy } = caller;
  const plan = resolveAgy({ cwd, env, home: cfg.home });
  if (plan === undefined)
    return { installed: false, sample: () => sampler.unverified("agy CLI not installed") };
  if (!plan.commands.every((command) => certainlyStarts(command))) deferNow("agy may not start");
  const group = typeof cfg.group === "string" ? cfg.group : "";
  const effectiveKey = JSON.stringify([
    plan.commands,
    plan.args,
    plan.options.cwd,
    plan.options.env.HOME ?? null,
    group.toLowerCase(),
  ]);
  return {
    installed: true,
    effectiveKey,
    sample: (now) => readUsage(plan, now, catalog, group, run),
  };
}
