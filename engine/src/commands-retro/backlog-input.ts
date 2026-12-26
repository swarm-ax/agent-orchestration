import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { readBoardPlan } from "../commands/board/board-plans.ts";
import { isMap } from "../commands/board/listing.ts";
import { parseRows, readLedger } from "../commands/retro/ledger.ts";
import { readAssets } from "../commands/selection/io.ts";
import { isAbsent } from "../commands/shared/sandbox.ts";
import { pythonRegex } from "../parity/regex.ts";
import {
  forgeRepo,
  repoAliases,
  timestamp,
  type Observation,
  type RankingInput,
} from "./backlog-ranking.ts";
import { deferNow, type RetroEnv } from "./types.ts";
function checkCheckout(cwd: string): void {
  for (let dir = realpathSync.native(cwd); ; dir = dirname(dir)) {
    if (
      ["AGENTS.md", ".agents/orchestration.md", "HEAD"].some((name) => !isAbsent(join(dir, name)))
    )
      deferNow("checkout policy or bare repository present");
    const git = join(dir, ".git");
    if (
      lstatSync(git, { throwIfNoEntry: false })?.isDirectory() === false ||
      pythonRegex("worktree|include", "i").test(readLedger(join(git, "config")) ?? "")
    )
      deferNow("checkout root configuration needs Python");
    if (dir === dirname(dir)) break;
  }
}
const ODD_TABLE = pythonRegex(String.raw`\r|\\\||\|\s*notes?\s*\|`, "i");
function plansIn(dir: string): RankingInput["plans"] {
  if (isAbsent(dir)) return [];
  if (!lstatSync(dir).isDirectory()) deferNow("plans path is not a plain directory");
  const names = readdirSync(dir).sort();
  const plans = [];
  for (const name of names) {
    if (!name.endsWith(".md") || name.endsWith(".log.md")) continue;
    const slug = name.slice(0, -3);
    if (pythonRegex("[^ -~]").test(slug) || names.includes(slug + ".threads.json"))
      deferNow("plan name or thread snapshot needs Python");
    const path = join(dir, name);
    if (ODD_TABLE.test(readLedger(path) ?? "")) deferNow("plan note or table form needs Python");
    const plan = readBoardPlan(path, slug);
    const cited = (plan.rows ?? []).some((row) => (row.state + (row.decision ?? "")).includes("#"));
    if (plan.holds.length || cited) deferNow("plan holds or cited blockers need Python");
    plans.push(plan);
  }
  return plans;
}
const OFFSET = pythonRegex(String.raw`(?:Z|[+-][0-9]{2}:[0-9]{2})\Z`);
function offsetTime(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !OFFSET.test(value)) deferNow("forge timestamp needs Python");
  return timestamp(value);
}
function readObservation(row: unknown, number: string, now: number): Observation | undefined {
  if (!isMap(row) || !pythonRegex(String.raw`^[1-9][0-9]{0,9}\Z`).test(number)) return undefined;
  const state = row.state;
  if (state !== "open" && state !== "closed" && state !== "merged") return undefined;
  if (
    Object.keys(row).some((key) => key.includes("signature")) ||
    (isMap(row.priority_fields) && Object.keys(row.priority_fields).length > 0)
  )
    deferNow("forge priority fields or signatures need Python");
  const at = offsetTime(row.ts);
  if (state === "open" && (at === undefined || at > now)) return undefined;
  const opened = state === "open" ? offsetTime(row.created_at) : undefined;
  return {
    state,
    fresh: at !== undefined && at <= now && now - at < 1800,
    ...(opened !== undefined && opened <= now ? { opened } : {}),
  };
}
function observationsIn(dir: string, now: number): Map<string, Observation> {
  const raw = JSON.parse(readLedger(join(dir, ".forge-states.json")) ?? "{}") as unknown;
  const result = new Map<string, Observation>();
  for (const [name, rows] of Object.entries(isMap(raw) ? raw : {})) {
    const repo = forgeRepo(name);
    if (repo === undefined || !isMap(rows)) continue;
    for (const [number, row] of Object.entries(rows)) {
      const observation = readObservation(row, number, now);
      if (observation === undefined) continue;
      const id = `${repo}#${number}`;
      if (result.has(id)) deferNow("duplicate forge observations need Python");
      result.set(id, observation);
    }
  }
  return result;
}
const map = (value: unknown) => (value instanceof Map ? value : new Map<unknown, unknown>());
function checkEnvironment(env: RetroEnv): void {
  const steering = pythonRegex(
    String.raw`^(?:ORCH_|GIT_|AGENT_ORCHESTRATION_(?!ASSETS\Z)|AO_(?!BUILD_|ENGINE\Z|ENGINE_DIR\Z|ENGINE_RECORD\Z|NO_DAEMON\Z|PYTHON_CLI\Z))`,
  );
  for (const [key, value] of Object.entries(env.env ?? {}))
    if (steering.test(key) && !(key === "AO_LEDGER_CACHE" && value === "0"))
      deferNow("steering variable");
}
export function readBacklog(env: RetroEnv, repo: string, nowArg: string | undefined): RankingInput {
  checkEnvironment(env);
  if (env.assetsPath === "" || env.assetsPath.startsWith("~"))
    deferNow("assets path needs expansion");
  const path = resolve(env.cwd, env.assetsPath);
  const dir = dirname(path);
  if (
    lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === false ||
    lstatSync(path, { throwIfNoEntry: false })?.isFile() === false
  )
    deferNow("assets path is not a plain file in a plain directory");
  checkCheckout(env.cwd);
  const assets = readAssets(path);
  if (assets.has("harnesses")) deferNow("harness asset overlays need Python");
  const preferences = map(assets.get("preferences"));
  const ledger = map(preferences.get("ledger"));
  const scoped = ["backlog", "priority", "board", "plans"].some((key) => preferences.has(key));
  if (scoped || ledger.has("backend")) deferNow("backlog configuration needs Python");
  const entries = isAbsent(dir) ? [] : readdirSync(dir);
  if (entries.some((name) => name.startsWith("ledger.jsonl.") && name !== "ledger.jsonl.lock"))
    deferNow("segmented or cached ledger needs Python");
  const now = nowArg === undefined ? Date.now() / 1000 : offsetTime(nowArg);
  if (now === undefined) deferNow("backlog clock needs Python");
  const text = readLedger(join(dir, "ledger.jsonl")) ?? "";
  if (text !== "" && !text.endsWith("\n")) deferNow("partial ledger line needs Python");
  const aliases = repoAliases(map(ledger.get("repo_aliases")));
  const plans = plansIn(join(dir, "plans"));
  const observations = observationsIn(dir, now);
  return { repo, now, aliases, plans, observations, rows: parseRows(text) };
}
