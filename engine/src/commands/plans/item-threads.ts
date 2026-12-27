import { basename, join, relative } from "node:path";

import { utf8Io } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import type { Flags, Rules } from "../shared/argv.ts";
import { mayColourUsage } from "../shared/help.ts";
import { deferNow, handled, type CommandResult } from "../shared/result.ts";
import { quoted } from "./hold.ts";
import { afterIds, cellOf, isThreadId } from "./item-meta.ts";
import { namesPlan, type Plan, type PlansEnv } from "./plan-file.ts";
import type { Row } from "./table.ts";

const HARNESS_TAG = pythonRegex(String.raw`^[a-z0-9][a-z0-9._-]*\Z`);
// What `str(uuid.UUID(value)) == value` accepts.
const SESSION_ID = pythonRegex(String.raw`^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\Z`);

/** The `item <mode> <plan>` words. */
export const MODES = new Set(["sync", "handoff", "ready", "lifecycle"]);

/** The thread flags of one `item` call. `ids` is undefined when no `--thread` was given. */
export type ThreadFlags = {
  ids: string[] | undefined;
  harness: string | undefined;
  replace: string | undefined;
};

/**
 * Takes the repeatable `--thread` out of the argv (argparse appends it); the rest parses as before.
 * A flag in `valued` keeps the token that follows it, so lifting a `--thread` never hands that
 * flag another one. A value that starts with `-` still defers here or in the flag reader.
 */
export function takeThreads(
  rules: Rules,
  argv: readonly string[],
  valued: readonly string[],
): { ids: string[] | undefined; rest: string[] } {
  const [ids, rest]: [string[], string[]] = [[], []];
  let at = 0;
  const next = (): string => {
    const value = argv[++at];
    if (value === undefined) return deferNow("flag value needs argparse");
    rules.token(value);
    return value;
  };
  for (; at < argv.length; at++) {
    const token = argv[at] ?? "";
    rules.token(token);
    if (token === "--thread") ids.push(next());
    else if (token.startsWith("--thread=")) ids.push(token.slice("--thread=".length));
    else if (valued.includes(token)) rest.push(token, next());
    else rest.push(token);
  }
  if (ids.some((id) => id.startsWith("-"))) deferNow("flag value needs argparse");
  return { ids: ids.length > 0 ? ids : undefined, rest };
}

export function threadFlags(flags: Flags, ids: string[] | undefined): ThreadFlags {
  const text = (flag: string): string | undefined => {
    const value = flags.get(flag);
    return typeof value === "string" ? value : undefined;
  };
  return { ids, harness: text("--thread-harness"), replace: text("--replace-thread") };
}

/** The first thread flag `_item_changes` refuses, in its order. */
export function badThreads({ ids, harness, replace }: ThreadFlags): string | undefined {
  const one = ids?.length === 1 ? ids[0] : undefined;
  if (replace !== undefined && (!isThreadId(replace) || one === undefined || !isThreadId(one)))
    return "pass --replace-thread=<old-id> and one --thread=<new-id>";
  const cleared = ids?.length === 1 && ids[0] === "";
  if (harness !== undefined) {
    if (ids === undefined || cleared || !HARNESS_TAG.test(harness))
      return "pass --thread-harness with at least one --thread and a lowercase harness ID";
    if (harness === "codex" && !ids.every((id) => SESSION_ID.test(id)))
      return "use a canonical Codex session UUID with --thread-harness codex";
  }
  if (ids !== undefined && !cleared && !ids.every(isThreadId))
    return "give --thread a valid ID (up to 200 characters) or pass --thread '' to clear assignments";
  return undefined;
}

/** `dict.fromkeys(t for t in a.thread if t)` as the Threads cell. */
export const threadsCell = (ids: readonly string[]): string =>
  [...new Set(ids.filter(Boolean))].join(", ");

/** The harness tags a row holds for its own threads (`_item_rows`). */
export function storedTags(raw: string, threads: readonly string[]): Map<string, string> {
  const tags = new Map<string, string>();
  if (raw === "") return tags;
  let stored: unknown;
  try {
    stored = JSON.parse(raw);
  } catch {
    // Python's reader takes `NaN` and friends, so an unread cell is not known to be empty.
    return deferNow("invalid Thread harnesses cell");
  }
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return tags;
  const held = new Map<string, unknown>(Object.entries(stored));
  for (const id of threads) {
    const tag = held.get(id);
    if (typeof tag === "string" && HARNESS_TAG.test(tag)) tags.set(id, tag);
  }
  return tags;
}

/** `json.dumps(tags, ensure_ascii=False)`; no tags is an empty cell. */
const dumpTags = (tags: ReadonlyMap<string, string>): string =>
  tags.size === 0
    ? ""
    : `{${[...tags].map(([id, tag]) => `${JSON.stringify(id)}: ${JSON.stringify(tag)}`).join(", ")}}`;

/**
 * `_apply_item`'s thread steps: `--replace-thread` rewrites the assigned list in place, and the
 * harness cell changes only when the tags do. Returns a refusal, or sets `changes`.
 */
export function assignThreads(
  row: Row,
  columns: ReadonlyMap<string, number>,
  flags: ThreadFlags,
  changes: Map<string, string>,
): string | undefined {
  const value = changes.get("threads");
  if (value === undefined) return undefined;
  const existing = afterIds(cellOf(row, columns, "threads"));
  const assigned = afterIds(value);
  const { replace, harness } = flags;
  if (replace !== undefined) {
    if (!existing.includes(replace) && !existing.includes(value))
      return "the old conversation is no longer assigned. Read the item with --json before updating";
    changes.set("threads", threadsCell(existing.map((id) => (id === replace ? value : id))));
  }
  const old = storedTags(cellOf(row, columns, "thread_harnesses"), existing);
  const tags = new Map<string, string>();
  for (const id of afterIds(changes.get("threads") ?? "")) {
    const tag = old.get(id);
    if (tag !== undefined) tags.set(id, tag);
  }
  if (harness !== undefined) for (const id of assigned) tags.set(id, harness);
  const same = tags.size === old.size && [...tags].every(([id, tag]) => old.get(id) === tag);
  if (!same) changes.set("thread_harnesses", dumpTags(tags));
  return undefined;
}

export function itemTarget(plan: Plan, env: PlansEnv): string {
  const raw = env.env.AGENT_ORCHESTRATION_ASSETS;
  const assets =
    raw !== undefined && raw !== ""
      ? raw
      : join(env.home, ".config/agent-orchestration/assets.yaml");
  const file = basename(plan.path);
  const slug = file.endsWith(".md") ? file.slice(0, -3) : file;
  const std = !MODES.has(slug) && !slug.startsWith("-") && namesPlan(env, assets, slug, plan.path);
  const rel = relative(env.cwd, plan.path);
  const target = std ? slug : rel === basename(rel) || rel.startsWith("-") ? `./${rel}` : rel;
  return quoted(target);
}

export function inProgressAction(plan: Plan, env: PlansEnv, id: string): string {
  return `fill <id> and <harness> from the dispatch and run orch.py item ${itemTarget(plan, env)} ${quoted(id)} '--thread=<id>' '--thread-harness=<harness>'`;
}

/** Plain words no flag takes as its value (a `valued` flag takes the next): argparse's leftovers. */
export function leftovers(
  rest: readonly string[],
  valued: readonly string[],
): { flags: string[]; extras: string[] } {
  const [flags, extras]: [string[], string[]] = [[], []];
  for (let at = 0; at < rest.length; at++) {
    const token = rest[at] ?? "";
    if (valued.includes(token)) {
      flags.push(...rest.slice(at, at + 2));
      at++;
    } else (token.startsWith("-") ? flags : extras).push(token);
  }
  return { flags, extras };
}

/** argparse's refusal of words past `<plan> <id-or-title>`; after `add` it may add an example. */
export function unrecognized(sel: string, extras: readonly string[], env: PlansEnv): CommandResult {
  if (sel === "add" || mayColourUsage(env.env)) deferNow("argparse words this refusal");
  utf8Io(env.env);
  // Every word has passed `opaqueArgument`, so a non-ASCII one already needed a UTF-8 locale.
  const usage = "usage: orch.py [-h] <command> ...\n";
  return handled(2, [], `${usage}orch.py: error: unrecognized arguments: ${extras.join(" ")}\n`);
}
