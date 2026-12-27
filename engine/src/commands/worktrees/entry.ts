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
function identity(ctx: wt.Context) {
  try {
    const common = wt.git(ctx, ctx.repo, "rev-parse", "--path-format=absolute", "--git-common-dir");
    if (!common.startsWith("/")) throw new wt.EncodingError();
    return wt.hash(wt.resolveMissing(common, true));
  } catch (error) {
    if (error instanceof wt.EncodingError) throw error;
    return undefined;
  }
}
function summary(ctx: wt.Context, assets: string, remaining: string[]) {
  try {
    const repo = identity(ctx);
    if (repo === undefined) return;
    const dir = dirname(wt.resolveMissing(assets, true));
    const eligible = remaining.map((p) => wt.hash(wt.resolveMissing(p, true)).slice(0, 16)).sort();
    const at = Date.now() / 1000,
      count = eligible.length;
    const data = JSON.stringify({ repo, at, min_idle_hours: ctx.hours, count, eligible }) + "\n";
    if (data.length <= 65536) publishWorktreeSummary(dir, ".worktrees-" + repo + ".json", data);
  } catch {
    // A best-effort summary cannot change the outcome of a removal.
  }
}
const restore = "action: restore access to the repository and rerun worktrees";
function verdict(entry: wt.Entry) {
  return typeof entry.reason === "string" || entry.reason === null
    ? entry.reason
    : entry.reason.lookup();
}
function recheck(ctx: wt.Context, item: wt.Entry) {
  try {
    const [fresh] = wt.inspect(ctx, wt.list(ctx), item.branch, item.path);
    if (!fresh) return "unreadable";
    const keep = verdict(fresh);
    if (keep !== null || fresh.branch !== item.branch) return keep ?? "unreadable";
    if (fresh.reason === null || typeof fresh.reason === "string") return null;
    // A forge call can outlast the local evidence. Recheck without querying the forge again.
    const [last] = wt.inspect(ctx, wt.list(ctx), item.branch, item.path);
    if (!last || last.branch !== item.branch || last.reason === null) return "unreadable";
    if (typeof last.reason === "string") return last.reason;
    return last.reason.head === fresh.reason.head ? null : "unpushed";
  } catch (error) {
    if (error instanceof wt.EncodingError) return "unreadable";
    throw error;
  }
}
function preflightSummary(ctx: wt.Context, retire: boolean, branch?: string) {
  if (branch === undefined && (retire || ctx.github)) identity(ctx);
}
function execute(
  ctx: wt.Context,
  assets: string,
  retire: boolean,
  branch?: string,
  outside = false,
): SliceCResult {
  let entries;
  try {
    const rows = wt.list(ctx);
    if (outside) return defer("worktrees policy needs Python");
    entries = wt.inspect(ctx, rows, branch);
    preflightSummary(ctx, retire, branch);
  } catch (error) {
    if (error instanceof wt.EncodingError) return defer("worktrees encoding needs Python");
    return done(restore + "\n", 1);
  }
  // Resolve all local inputs before the first adapter call. Never replay effects in Python.
  const lines: string[] = [];
  try {
    const initial = entries.map((item) => ({ item, reason: verdict(item) }));
    const remaining = new Set<string>();
    let failed = false;
    for (const { item, reason } of initial) {
      if (reason === null && item.branch === undefined) remaining.add(item.path);
      let keep = reason ?? (retire ? recheck(ctx, item) : null);
      if (keep === null && retire) {
        if (wt.remove(ctx, item.path)) remaining.delete(item.path);
        else {
          keep = "remove-failed";
          failed = true;
        }
      }
      lines.push(keep === null ? "retire " + item.name : "keep " + item.name + " " + keep);
    }
    if (branch === undefined) summary(ctx, assets, [...remaining]);
    lines.push(failed ? "action: inspect worktrees and retry failed removals" : "action: ok");
    return done([...lines, ""].join("\n"), failed ? 1 : 0);
  } catch {
    return done([...lines, restore, ""].join("\n"), 1);
  }
}
function regularText(path: string): string {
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
function preferences(path: string) {
  const text = regularText(path);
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
  if (settings === null || settings === undefined) return { hours: 24, disabled: false };
  if (!(settings instanceof Map)) throw new Error("map");
  for (const [k, v] of Array.from(settings)) if (!validSetting(k, v, floats)) throw new Error();
  return {
    hours: Number(settings.get("min_idle_hours") ?? 24),
    disabled: settings.get("retire") === "off",
  };
}
function argumentsOf(argv: readonly string[]) {
  try {
    const flags = "--repo --repo-dir --adapter --assets --branch".split(" ");
    const parsed = parseArgs(
      argv,
      flags,
      ["--full", "--retire"],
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
function ambiguousHeading(root: string) {
  try {
    // Python IGNORECASE also matches dotted and dotless I in Orchestration.
    const text = regularText(resolve(root, "AGENTS.md"));
    return text
      .split("\n")
      .some((line) => line.includes("##") && (line.includes("ı") || line.includes("İ")));
  } catch {
    return true;
  }
}
function policyState(ctx: wt.Context): "ok" | "outside" | "defer" {
  const top = wt.topDir(ctx);
  if (top === undefined) return "defer";
  for (const root of new Set(top ? [ctx.repo, top] : [ctx.repo])) {
    const p = readPolicy(root, () => [], true);
    if (p.source !== ".agents/orchestration.md" && ambiguousHeading(root)) return "defer";
    if (p.errors.length || p.fields.has("Worktrees") || p.invalidFields.has("Worktrees"))
      return "defer";
  }
  return top ? "ok" : "outside";
}
function validatePaths(dir: string, file: string) {
  const last = file.split("/").pop() ?? "";
  const bad = dir.split("/").includes("..") || file.startsWith("~") || file.startsWith("//");
  if (bad || !last || last === "." || last === "..") throw new Error("path");
}
export const runWorktrees: Handler = (argv, scope) => {
  const parsed = argumentsOf(argv);
  if (!parsed) return defer("worktrees arguments need Python");
  const { cwd, env } = scope;
  if (Object.keys(env).some((k) => env[k] !== undefined && isGitStateEnv(k)))
    return defer("worktrees git environment needs Python");
  let repo, assets;
  try {
    const dir = pathFlag(parsed, "--repo") ?? pathFlag(parsed, "--repo-dir") ?? ".";
    const file = pathFlag(parsed, "--assets") ?? scope.assetsPath;
    validatePaths(dir, file);
    const baseCwd = fs.realpathSync(cwd);
    repo = resolve(baseCwd, dir);
    assets = file.startsWith("/") ? file : baseCwd + "/" + file;
    if (!fs.statSync(repo).isDirectory()) throw new Error("repo");
    wt.resolveMissing(assets, true);
  } catch {
    return defer("worktrees path needs Python");
  }
  let config;
  try {
    config = preferences(assets);
  } catch {
    return defer("worktrees preferences need Python");
  }
  const ctx = { cwd, repo, env, hours: config.hours, github: parsed.flags.has("--adapter") };
  if (ctx.github && ((env.GH_REPO ?? "") !== "" || (env.GH_HOST ?? "") !== ""))
    return defer("worktrees GitHub override needs Python");
  const policy = policyState(ctx);
  if (policy === "defer") return defer("worktrees policy needs Python");
  const branch = parsed.flags.get("--branch") as string | undefined;
  const retire = parsed.flags.has("--retire");
  if (retire && config.disabled)
    return done(
      "action: retirement disabled; set preferences.worktrees.retire to advise to enable it\n",
    );
  return execute(ctx, assets, retire, branch, policy === "outside");
};
