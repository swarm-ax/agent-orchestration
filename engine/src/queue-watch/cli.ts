import { parseArgs } from "node:util";

import { pythonRegex } from "../parity/regex.ts";
import { healthStatus, RETRY_ACTION } from "./health.ts";
// `orch queue-watch`: register pull requests to watch, cancel a watch, or list them.
import { heldNoticeLine } from "./held-health.ts";
import { runServiceInstall } from "./service-install.ts";
import { assertIsolatedTestState } from "./state-dir.ts";
import { addWatch, readRecords, removeWatch, REPO_SLUG, SHA, stateDir, type Env } from "./store.ts";

export const USAGE =
  "usage: queue-watch add <pr> --repo <owner/name> [--head <sha>] [--thread <id>] [--label <queue-label>]... [--inspect <command>] | remove <pr> --repo <owner/name> | status | serve [--once] [--interval <seconds>] | install [--apply] | uninstall [--apply]";
const NUMBER = pythonRegex(String.raw`^[1-9][0-9]*\Z`);

const out = (line: string): void => console.log(line);

function status(dir: string, env: Env): number {
  const listed = readRecords(dir);
  const records = listed.flatMap(({ record }) => (record === undefined ? [] : [record]));
  const watches = records.flatMap(({ watch }) => (watch === null ? [] : [watch]));
  const now = Date.now();
  const health = healthStatus(dir, now);
  out(`queue-watch: ${health}`);
  out(`watches: ${watches.length}`);
  for (const { repo, pr, head, thread } of watches)
    out(`#${pr} ${repo} head=${head ?? "-"} thread=${thread}`);
  const waiting = records.reduce((sum, { pending }) => sum + pending.length, 0);
  out(`notices waiting for delivery: ${waiting}`);
  const held = heldNoticeLine(env, now, records);
  if (held !== "") console.error(held);
  if (health !== "running") out(RETRY_ACTION);
  const problems = listed.filter(({ problem }) => problem !== "");
  for (const { problem } of problems) console.error(`error: ${problem}`);
  return problems.length === 0 && held === "" ? 0 : 2;
}

const OPTIONS = {
  repo: { type: "string" },
  head: { type: "string" },
  thread: { type: "string" },
  label: { type: "string", multiple: true },
  inspect: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;
type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS }>>["values"];

/** Only `add` uses these: ignoring one elsewhere would act on more than was asked. */
function refuseUnused(command: string, values: Values): void {
  const unused = [
    command === "status" && values.repo !== undefined ? "--repo" : "",
    values.head === undefined ? "" : "--head",
    values.thread === undefined ? "" : "--thread",
    values.label === undefined ? "" : "--label",
    values.inspect === undefined ? "" : "--inspect",
  ].find((name) => name !== "");
  if (unused !== undefined)
    throw new Error(`${command} does not use ${unused}; action: rerun without it`);
}

function add(dir: string, values: Values, env: Env, repo: string, pr: number): void {
  const thread = values.thread ?? env["T3CODE_THREAD_ID"] ?? "";
  if (thread.trim() === "") throw new Error("no thread to notify; action: pass --thread <id>");
  const head = values.head?.toLowerCase() ?? null;
  if (head !== null && !SHA.test(head))
    throw new Error("--head is not a full commit SHA; action: pass the one gh pr view shows");
  const labels = (values.label ?? []).map((label) => label.toLowerCase());
  const inspect = values.inspect ?? "";
  addWatch(dir, { repo, pr, head, thread, labels, inspect }, Date.now());
  out(`registered: ${repo}#${pr} thread=${thread}`);
  if (healthStatus(dir, Date.now()) !== "running") out(RETRY_ACTION);
}

function dispatch(args: string[], env: Env): number {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: OPTIONS });
  if (values.help === true) {
    out(USAGE);
    return 0;
  }
  const [command = "", pr = "", ...extra] = positionals;
  const dir = stateDir(env);
  if (dir === undefined) throw new Error("set HOME or XDG_STATE_HOME to an absolute path");
  assertIsolatedTestState(dir, env);
  if (command !== "add") refuseUnused(command, values);
  if (command === "status" && positionals.length === 1) return status(dir, env);
  const number = NUMBER.test(pr) && extra.length === 0 ? Number(pr) : 0;
  const repo = (values.repo ?? "").toLowerCase();
  if (!Number.isSafeInteger(number) || number === 0 || !REPO_SLUG.test(repo))
    throw new Error(USAGE);
  if (command === "add") add(dir, values, env, repo, number);
  else if (command === "remove")
    out(
      `${removeWatch(dir, repo, number, Date.now()) ? "removed" : "not registered"}: ${repo}#${number}`,
    );
  else throw new Error(USAGE);
  return 0;
}

export function runQueueWatch(args: string[], env: Env, platform?: string): number {
  try {
    const [route, ...rest] = args;
    if (route === "install" || route === "uninstall") {
      const { values } = parseArgs({
        args: rest,
        options: { apply: { type: "boolean" }, help: OPTIONS.help },
      });
      if (values.help === true) {
        out(USAGE);
        return 0;
      }
      const dir = stateDir(env);
      if (dir !== undefined) assertIsolatedTestState(dir, env);
      return runServiceInstall(route, values.apply === true, env, platform);
    }
    return dispatch(args, env);
  } catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}
