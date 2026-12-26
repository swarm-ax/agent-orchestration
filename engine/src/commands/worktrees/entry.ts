import { closeSync, constants, fstatSync, openSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { isGitStateEnv, preference, parseYaml } from "../../core/entry.ts";
import { casefold } from "../../plan-catalog/states.ts";
import { defer, type Handler, type SliceCResult } from "../../slice-router/slice-c-base.ts";
import { publishWorktreeSummary } from "../../slice-router/worktrees-summary-file.ts";
import { parseArgs, pathFlag } from "../board/args.ts";
import { readPolicy } from "../selection/io.ts";
import type { Context } from "./inspect.ts";
import { git, hash, inspect, list, resolveMissing, EncodingError } from "./inspect.ts";

function answer(stdout: string, exitCode = 0): SliceCResult {
  return { status: "handled", exitCode, stdout, stderr: "" };
}
function summary(ctx: Context, assets: string, remaining: string[]) {
  try {
    const common = git(ctx, ctx.repo, "rev-parse", "--path-format=absolute", "--git-common-dir");
    const repo = hash(resolveMissing(common));
    const eligible = remaining.map((p) => hash(resolveMissing(p)).slice(0, 16)).sort();
    const at = Date.now() / 1000,
      count = eligible.length;
    const data = JSON.stringify({ repo, at, min_idle_hours: ctx.hours, count, eligible }) + "\n";
    if (data.length > 65536) return;
    publishWorktreeSummary(dirname(resolveMissing(assets)), ".worktrees-" + repo + ".json", data);
  } catch {
    // Python treats this transient cache as best effort.
  }
}

function execute(ctx: Context, assets: string, branch: string | undefined): SliceCResult {
  try {
    const rows = list(ctx);
    // With one selected row, encoding checks finish before its adapter call.
    if (
      ctx.github &&
      (branch === undefined || rows.filter((row) => row.branch === branch).length > 1)
    )
      return defer("worktrees adapter needs a single branch checkout");
    const entries = inspect(ctx, rows, branch);
    const eligible = entries.filter((e) => e.reason === null && e.branch === undefined);
    if (branch === undefined)
      summary(
        ctx,
        assets,
        eligible.map((e) => e.path),
      );
    const lines = entries.map(({ name, reason }) =>
      reason === null ? "retire " + name : "keep " + name + " " + reason,
    );
    return answer([...lines, "action: ok", ""].join("\n"));
  } catch (error) {
    if (error instanceof EncodingError) return defer("worktrees encoding needs Python");
    return answer("action: restore access to the repository and rerun worktrees\n", 1);
  }
}

function assetsText(path: string): string {
  const info = statSync(path, { throwIfNoEntry: false });
  if (info === undefined) return "";
  if (!info.isFile()) throw new Error("assets are not regular");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("assets changed type");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(fd));
  } finally {
    closeSync(fd);
  }
}
function validCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 2147483647;
}
function preferences(path: string) {
  const text = assetsText(path);
  if (text.startsWith("\ufeff\ufeff")) return;
  const floats = new Set<number>();
  const state = { discarded: false };
  const assets = parseYaml(text, {
    number: (raw) => {
      if (raw.includes(".")) floats.add(Number(raw));
    },
    discarded: () => {
      state.discarded = true;
    },
  });
  if (state.discarded || !(assets instanceof Map) || assets.has("harnesses")) return;
  const pools = assets.get("providers");
  if (Array.isArray(pools)) {
    const ids = pools.flatMap((p: unknown) => {
      const id: unknown = p instanceof Map ? p.get("id") : undefined;
      return typeof id === "string" && id !== "" ? [casefold(id)] : [];
    });
    if (new Set(ids).size !== ids.length) return;
  }
  const settings = preference(assets, "worktrees");
  if (settings === null || settings === undefined) return 24;
  if (!(settings instanceof Map)) return;
  for (const [key, value] of settings) {
    if (key === "retire" && typeof value === "string" && ["auto", "off", "advise"].includes(value))
      continue;
    if (key !== "min_idle_hours" && key !== "advise_over") return;
    if (!validCount(value) || floats.has(value)) return;
  }
  return Number(settings.get("min_idle_hours") ?? 24);
}
function argumentsOf(argv: readonly string[]) {
  try {
    const parsed = parseArgs(
      argv,
      ["--repo", "--repo-dir", "--adapter", "--assets", "--branch"],
      ["--full"],
      ["--repo", "--repo-dir", "--assets"],
    );
    if (
      parsed.positionals.length ||
      (parsed.flags.has("--repo") && parsed.flags.has("--repo-dir")) ||
      (parsed.flags.has("--adapter") && parsed.flags.get("--adapter") !== "github")
    )
      return;
    return parsed;
  } catch {
    return;
  }
}
function retirementFlag(arg: string) {
  const name = arg.split("=", 1)[0] ?? "";
  return name.length > 2 && "--retire".startsWith(name);
}
function supportedPolicy(ctx: Context) {
  let top = ctx.repo;
  try {
    top = git(ctx, ctx.repo, "rev-parse", "--show-toplevel") || ctx.repo;
    if (top.includes("\r")) return false;
  } catch (error) {
    if (error instanceof EncodingError) return false;
  }
  for (const root of new Set([ctx.repo, top])) {
    const policy = readPolicy(root, () => [], true);
    if (
      policy.errors.length ||
      policy.fields.has("Worktrees") ||
      policy.invalidFields.has("Worktrees")
    )
      return false;
  }
  return true;
}
export const runWorktrees: Handler = (argv, scope) => {
  if (argv.some(retirementFlag)) return defer("worktrees retirement needs Python");
  const parsed = argumentsOf(argv);
  if (!parsed) return defer("worktrees arguments need Python");
  const { cwd, env } = scope;
  if (Object.keys(env).some((k) => env[k] !== undefined && isGitStateEnv(k)))
    return defer("worktrees git environment needs Python");
  let repo, assets;
  try {
    const dir = pathFlag(parsed, "--repo") ?? pathFlag(parsed, "--repo-dir") ?? ".";
    const file = pathFlag(parsed, "--assets") ?? scope.assetsPath;
    const assetsParts = file.split("/");
    if (
      dir.split("/").includes("..") ||
      file.startsWith("~") ||
      file.startsWith("//") ||
      assetsParts.includes("..") ||
      file.endsWith("/") ||
      assetsParts.slice(1).includes(".")
    )
      return defer("worktrees path needs Python");
    repo = resolve(cwd, dir);
    assets = resolve(cwd, file);
    if (!statSync(repo).isDirectory()) return defer("worktrees path needs Python");
  } catch {
    return defer("worktrees path needs Python");
  }
  let config;
  try {
    config = preferences(assets);
  } catch {
    return defer("worktrees preferences need Python");
  }
  if (config === undefined) return defer("worktrees preferences need Python");
  const ctx = { cwd, repo, env, hours: config, github: parsed.flags.has("--adapter") };
  if (!supportedPolicy(ctx)) return defer("worktrees policy needs Python");
  return execute(ctx, assets, parsed.flags.get("--branch") as string | undefined);
};
