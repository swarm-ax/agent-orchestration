import * as fs from "node:fs";
import { dirname, resolve } from "node:path";

import { isGitStateEnv, preference, parseYaml } from "../../core/entry.ts";
import { casefold } from "../../plan-catalog/states.ts";
import { defer, type Handler, type SliceCResult } from "../../slice-router/slice-c-base.ts";
import { publishWorktreeSummary } from "../../slice-router/worktrees-summary-file.ts";
import { parseArgs, pathFlag } from "../board/args.ts";
import { readPolicy } from "../selection/io.ts";
import * as wt from "./inspect.ts";

function done(stdout: string, exitCode = 0): SliceCResult {
  return { status: "handled", exitCode, stdout, stderr: "" };
}
function summary(ctx: wt.Context, dir: string, remaining: string[]) {
  try {
    const common = wt.git(ctx, ctx.repo, "rev-parse", "--path-format=absolute", "--git-common-dir");
    const repo = wt.hash(wt.resolveMissing(common, true));
    const eligible = remaining.map((p) => wt.hash(wt.resolveMissing(p, true)).slice(0, 16)).sort();
    const at = Date.now() / 1000,
      count = eligible.length;
    const data = JSON.stringify({ repo, at, min_idle_hours: ctx.hours, count, eligible }) + "\n";
    if (data.length <= 65536) publishWorktreeSummary(dir, ".worktrees-" + repo + ".json", data);
  } catch (error) {
    if (error instanceof wt.EncodingError) throw error;
  }
}
function execute(ctx: wt.Context, dir: string, branch?: string, outside = false): SliceCResult {
  try {
    const rows = wt.list(ctx);
    if (outside) return defer("worktrees policy needs Python");
    if (ctx.github && (branch === undefined || rows.filter((r) => r.branch === branch).length > 1))
      return defer("worktrees adapter needs a single branch checkout");
    const entries = wt.inspect(ctx, rows, branch);
    if (branch === undefined) {
      const ok = entries.flatMap((e) =>
        e.reason === null && e.branch === undefined ? [e.path] : [],
      );
      summary(ctx, dir, ok);
    }
    const lines = entries.map(({ name, reason }) =>
      reason === null ? "retire " + name : "keep " + name + " " + reason,
    );
    return done([...lines, "action: ok", ""].join("\n"));
  } catch (error) {
    if (error instanceof wt.EncodingError) return defer("worktrees encoding needs Python");
    return done("action: restore access to the repository and rerun worktrees\n", 1);
  }
}
function assetsText(path: string): string {
  try {
    if (!fs.statSync(path).isFile()) throw new Error("assets are not regular");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error("assets changed type");
    return wt.strictUtf8.decode(fs.readFileSync(fd));
  } finally {
    fs.closeSync(fd);
  }
}
function validSetting(k: string, v: unknown, floats: Set<number>) {
  if (k === "retire") return typeof v === "string" && ["auto", "off", "advise"].includes(v);
  if (k !== "min_idle_hours" && k !== "advise_over") return false;
  return (
    typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 2147483647 && !floats.has(v)
  );
}
function preferences(path: string): number {
  const text = assetsText(path);
  if (text.startsWith("\ufeff\ufeff")) throw new Error("bom");
  const floats = new Set<number>(),
    state = { discarded: false };
  const assets = parseYaml(text, {
    number: (raw) => {
      if (raw.includes(".")) floats.add(Number(raw));
    },
    discarded: () => {
      state.discarded = true;
    },
  });
  if (state.discarded || !(assets instanceof Map) || assets.has("harnesses")) throw new Error("a");
  const pools = assets.get("providers");
  const ids = (Array.isArray(pools) ? pools : []).flatMap((p: unknown) => {
    const id: unknown = p instanceof Map ? p.get("id") : "";
    return typeof id === "string" && id !== "" ? [casefold(id)] : [];
  });
  if (new Set(ids).size !== ids.length) throw new Error("dup");
  const settings = preference(assets, "worktrees");
  if (settings === null || settings === undefined) return 24;
  if (!(settings instanceof Map)) throw new Error("map");
  for (const [k, v] of settings) if (!validSetting(k, v, floats)) throw new Error();
  return Number(settings.get("min_idle_hours") ?? 24);
}
function argumentsOf(argv: readonly string[]) {
  try {
    const flags = "--repo --repo-dir --adapter --assets --branch".split(" ");
    const parsed = parseArgs(argv, flags, ["--full"], ["--repo", "--repo-dir", "--assets"]);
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
function isRetire(arg: string) {
  const name = arg.split("=", 1)[0] ?? "";
  return name.length > 2 && "--retire".startsWith(name);
}
function policyState(ctx: wt.Context): "ok" | "outside" | "defer" {
  const top = wt.topDir(ctx);
  if (top === undefined) return "defer";
  for (const root of new Set(top ? [ctx.repo, top] : [ctx.repo])) {
    const p = readPolicy(root, () => [], true);
    if (p.errors.length || p.fields.has("Worktrees") || p.invalidFields.has("Worktrees"))
      return "defer";
  }
  return top ? "ok" : "outside";
}
export const runWorktrees: Handler = (argv, scope) => {
  if (argv.some(isRetire)) return defer("worktrees retirement needs Python");
  const parsed = argumentsOf(argv);
  if (!parsed) return defer("worktrees arguments need Python");
  const { cwd, env } = scope;
  if (Object.keys(env).some((k) => env[k] !== undefined && isGitStateEnv(k)))
    return defer("worktrees git environment needs Python");
  let repo, assets, summaryDir;
  try {
    const dir = pathFlag(parsed, "--repo") ?? pathFlag(parsed, "--repo-dir") ?? ".";
    const file = pathFlag(parsed, "--assets") ?? scope.assetsPath;
    const last = file.split("/").pop() ?? "";
    const bad = dir.split("/").includes("..") || file.startsWith("~") || file.startsWith("//");
    if (bad || !last || last === "." || last === "..") throw new Error("path");
    const baseCwd = fs.realpathSync(cwd);
    repo = resolve(baseCwd, dir);
    assets = file.startsWith("/") ? file : baseCwd + "/" + file;
    if (!fs.statSync(repo).isDirectory()) throw new Error("repo");
    summaryDir = dirname(wt.resolveMissing(assets, true));
  } catch {
    return defer("worktrees path needs Python");
  }
  let config: number;
  try {
    config = preferences(assets);
  } catch {
    return defer("worktrees preferences need Python");
  }
  const ctx = { cwd, repo, env, hours: config, github: parsed.flags.has("--adapter") };
  const policy = policyState(ctx);
  if (policy === "defer") return defer("worktrees policy needs Python");
  const branch = parsed.flags.get("--branch") as string | undefined;
  return execute(ctx, summaryDir, branch, policy === "outside");
};
