// `orch queue-watch`: register pull requests to watch, cancel a watch, or list them.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";

import { pythonRegex } from "../parity/regex.ts";
import {
  addWatch,
  listRecords,
  readWatch,
  removeWatch,
  REPO_SLUG,
  SHA,
  stateDir,
  type Env,
} from "./store.ts";

const USAGE =
  "usage: queue-watch add <pr> --repo <owner/name> [--head <sha>] [--thread <id>] [--label <queue-label>]... [--inspect <command>] | remove <pr> --repo <owner/name> | status";
const NUMBER = pythonRegex("^[1-9][0-9]*$");

const NO_SERVICE =
  "action: keep watching with cli.ts wait (or your PR-watch tool); no service checks these watches yet";

const out = (line: string): void => console.log(line);

function status(dir: string): number {
  out("queue-watch: not running");
  const watches = listRecords(join(dir, "watches"));
  out(`watches: ${watches.length}`);
  for (const path of watches) {
    const watch = readWatch(path);
    if (watch === undefined) out(`unreadable: ${path}; action: delete it`);
    else out(`#${watch.pr} ${watch.repo} head=${watch.head || "-"} thread=${watch.thread}`);
  }
  out(`notices waiting for delivery: ${listRecords(join(dir, "outbox")).length}`);
  out(NO_SERVICE);
  return 0;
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
  out(`registered: ${repo}#${pr} thread=${thread}`);
  out(NO_SERVICE);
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
  if (command === "status" && pr === "") return status(dir);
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

export function runQueueWatch(args: string[], env: Env = process.env): number {
  try {
    return dispatch(args, env);
  } catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}
