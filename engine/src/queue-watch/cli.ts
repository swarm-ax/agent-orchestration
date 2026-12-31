// `orch queue-watch`: register pull requests, run the service, or report what it is doing.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";

import { pythonRegex } from "../parity/regex.ts";
import { serve } from "./daemon.ts";
import { dropTokens, ghTransport } from "./github.ts";
import { stateDir, type Env } from "./state-dir.ts";
import {
  addWatch,
  healthProblem,
  listRecords,
  readHealth,
  readWatch,
  removeWatch,
  REPO_SLUG,
  serviceRunning,
  SHA,
} from "./store.ts";

const USAGE =
  "usage: queue-watch add <pr> --repo <owner/name> [--head <sha>] [--thread <id>] [--label <queue-label>]... [--inspect <command>] | remove <pr> --repo <owner/name> | status | serve [--interval <sec 5..120>] [--once]";
const NUMBER = pythonRegex("^[1-9][0-9]*$");

const out = (line: string): void => console.log(line);

function status(dir: string): number {
  const health = readHealth(dir);
  const running = serviceRunning(dir);
  const problem = healthProblem(dir, Date.now());
  if (problem !== undefined) out(`queue-watch: unhealthy (${problem})`);
  else if (!running || health === undefined) out("queue-watch: not running");
  else out(`queue-watch: running pid=${health.pid} last_ok=${health.lastOkAt || "never"}`);
  const watches = listRecords(join(dir, "watches"));
  out(`watches: ${watches.length}`);
  for (const path of watches) {
    const watch = readWatch(path);
    if (watch === undefined) out(`unreadable: ${path}; action: delete it`);
    else out(`#${watch.pr} ${watch.repo} head=${watch.head || "-"} thread=${watch.thread}`);
  }
  out(`notices waiting for delivery: ${listRecords(join(dir, "outbox")).length}`);
  if (!running || problem !== undefined)
    out("action: keep watching with cli.ts wait (or your PR-watch tool) until the service runs");
  return 0;
}

const OPTIONS = {
  repo: { type: "string" },
  head: { type: "string" },
  thread: { type: "string" },
  label: { type: "string", multiple: true },
  inspect: { type: "string" },
  interval: { type: "string" },
  once: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;
type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS }>>["values"];

function start(dir: string, values: Values, env: Env): Promise<number> {
  const interval = Number(values.interval ?? "30");
  if (!(Number.isInteger(interval) && interval >= 5 && interval <= 120)) throw new Error(USAGE);
  const service = { dir, github: ghTransport(env), log: out, now: Date.now };
  return serve(service, interval * 1000, values.once === true);
}

function add(dir: string, values: Values, env: Env, repo: string, pr: number): void {
  const thread = values.thread ?? env["T3CODE_THREAD_ID"] ?? "";
  if (thread === "") throw new Error("no thread to notify; action: pass --thread <id>");
  const head = (values.head ?? "").toLowerCase();
  if (head !== "" && !SHA.test(head))
    throw new Error("--head is not a full commit SHA; action: pass the one gh pr view shows");
  addWatch(dir, {
    id: randomUUID(),
    repo,
    pr,
    head,
    thread,
    labels: (values.label ?? []).map((label) => label.toLowerCase()),
    inspect: values.inspect ?? "",
  });
  out(`watching: ${repo}#${pr} thread=${thread}`);
  const problem = healthProblem(dir, Date.now());
  if (problem !== undefined)
    out(`warning: queue-watch is unhealthy (${problem}); action: run orch queue-watch status`);
}

async function dispatch(args: string[], env: Env): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: OPTIONS });
  if (values.help === true) {
    out(USAGE);
    return 0;
  }
  const [command = "", pr = "", ...extra] = positionals;
  const dir = stateDir(env);
  if (dir === undefined) throw new Error("set HOME or XDG_STATE_HOME to an absolute path");
  if (command === "status" && pr === "") return status(dir);
  if (command === "serve" && pr === "") return start(dir, values, env);
  const number = NUMBER.test(pr) && extra.length === 0 ? Number(pr) : 0;
  const repo = values.repo ?? "";
  if (number === 0 || !REPO_SLUG.test(repo)) throw new Error(USAGE);
  if (command === "add") add(dir, values, env, repo, number);
  else if (command === "remove") {
    removeWatch(dir, repo, number);
    out(`removed: ${repo}#${number}`);
  } else throw new Error(USAGE);
  return 0;
}

export async function runQueueWatch(args: string[], env: Env = process.env): Promise<number> {
  dropTokens();
  try {
    return await dispatch(args, env);
  } catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}
