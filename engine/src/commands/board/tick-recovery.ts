// The recovery blocks of an all-plans tick: `_conversation_steps` and `_print_conversation_groups`
// in skills/agent-orchestration/scripts/orch_tick.py, with `--mine`'s own-thread filter.
import { join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { claimKey, type Observation, type SelectedBlock } from "../../supervision/entry.ts";
import {
  CAP,
  PLAN_LINE_MAX,
  filled,
  more,
  shellQuote,
  shown,
  width,
} from "../../supervision/text.ts";
import { deferNow } from "../selection/types.ts";
import { absPath, expandUser, pyJoin } from "../shared/paths.ts";
import { realPathLoose } from "../shared/sandbox.ts";
import type { Parsed } from "./args.ts";
import type { Rows } from "./input.ts";
import { isMap, own } from "./listing.ts";

export type RecoveryOptions = {
  /** Resolved `--assets` path for `exhaust` and `select` (omitted when `--assets` was not passed). */
  assets?: string;
  /** Resolved `--assets` path for `item` commands (omitted when matching default assets). */
  itemAssets?: string;
  /** Resolved `--repo` path for `item` commands (omitted when `--repo` was not passed). */
  repo?: string;
};

type ScopeEnv = { cwd: string; home: string; env?: NodeJS.ProcessEnv };

const COMMAND_KINDS = new Set([
  "no-thread",
  "self-assigned",
  "finished-unreported",
  "not open",
  "quota",
  "failed",
]);

/** Whether this alert's recovery block emits `orch.py` commands using `--assets` or `--repo`. */
export const usesRecoveryOptions = (alert: Observation): boolean =>
  COMMAND_KINDS.has(alert.classification);

/** Resolve `--assets` and `--repo` for recovery commands matching Python's `orch_tick.py` and `_item_action`. */
export function recoveryOptions(env: ScopeEnv, parsed: Parsed): RecoveryOptions {
  const vars = env.env ?? process.env;
  const home = vars.HOME ?? env.home;
  const rawAssets = parsed.flags.get("--assets");
  const rawRepo = parsed.flags.get("--repo");
  let assets: string | undefined;
  let itemAssets: string | undefined;
  if (typeof rawAssets === "string") {
    const expanded = absPath(rawAssets, env.cwd, home);
    if (expanded === undefined) return deferNow("assets path needs Python");
    assets = expanded;
    const rawEnv = vars.AGENT_ORCHESTRATION_ASSETS;
    const defPath =
      rawEnv !== undefined && rawEnv !== ""
        ? rawEnv
        : expandUser("~/.config/agent-orchestration/assets.yaml", home);
    if (defPath === undefined) return deferNow("assets path needs Python");
    // Match `orch_plans.py:_item_action`: `realpath(ap)` and `realpath(def_assets())` do not expand `~`.
    if (realPathLoose(pyJoin(env.cwd, rawAssets)) !== realPathLoose(pyJoin(env.cwd, defPath)))
      itemAssets = expanded;
  }
  let repo: string | undefined;
  if (typeof rawRepo === "string") {
    const expanded = absPath(rawRepo, env.cwd, home);
    if (expanded === undefined) return deferNow("repo path needs Python");
    repo = expanded;
  }
  return {
    ...(assets === undefined ? {} : { assets }),
    ...(itemAssets === undefined ? {} : { itemAssets }),
    ...(repo === undefined ? {} : { repo }),
  };
}

const unprintable = pythonRegex(String.raw`[^\x20-\x7e]`);
const CONTINUE_TEXT = "Continue the assigned work and report the outcome.";
const CONTINUE = `"${CONTINUE_TEXT}"`;

/** Date, time with seconds and a zone in whole minutes, year 1 on: what both languages read alike. */
const plainStamp = pythonRegex(
  String.raw`^(?!0000)[0-9]{4}-[0-9]{2}-[0-9]{2}[T ](?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]{1,6})?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])\Z`,
);

const printable = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);

/**
 * The one guard on the raw rows, before `conversation` or `t3Rows` sort, merge or drop any of them:
 * a text or timestamp Python may read differently defers before the lock is taken.
 */
export function requirePlainInput({ plain }: Rows): void {
  for (const row of plain.raw) {
    if (!isMap(row)) continue;
    for (const key of plain.texts) {
      const text = own(row, key);
      if (
        text !== undefined &&
        text !== null &&
        !(typeof text === "string" && printable.test(text))
      )
        deferNow("row text needs Python");
    }
    for (const key of plain.stamps) {
      const stamp = own(row, key);
      if (typeof stamp === "string" && !plainStamp.test(stamp))
        deferNow("timestamp form needs Python");
    }
  }
}

/** What the blocks do not port: text beyond ASCII. */
export function requireRecoverable(
  alerts: readonly Observation[],
  pdir: string,
  opts: RecoveryOptions = {},
): void {
  for (const alert of alerts) {
    const texts = [pdir, alert.plan, alert.item, alert.thread ?? "", alert.owning_thread ?? ""];
    texts.push(alert.harness ?? "", alert.last_activity_at ?? "");
    texts.push(opts.assets ?? "", opts.itemAssets ?? "", opts.repo ?? "");
    if (texts.some((text) => unprintable.test(text))) deferNow("recovery text needs Python");
  }
}

function itemOptionArgs(opts: RecoveryOptions): string[] {
  const out: string[] = [];
  if (opts.itemAssets !== undefined) out.push("--assets", opts.itemAssets);
  if (opts.repo !== undefined) out.push("--repo", opts.repo);
  return out;
}

function itemCommandWords(
  target: string,
  selector: string,
  mode: "handoff" | undefined,
  flags: readonly string[],
  opts: RecoveryOptions,
): string[] {
  const options = itemOptionArgs(opts);
  if (mode !== undefined) return ["orch.py", "item", mode, target, ...flags, ...options];
  if (selector.startsWith("-"))
    return ["orch.py", "item", ...flags, ...options, "--", target, selector];
  return ["orch.py", "item", target, selector, ...flags, ...options];
}

/** `_conversation_command`: break a long command between shell arguments unless `--full`. */
function command(label: string, words: readonly string[], full: boolean, raw?: string): string[] {
  const quoted = words.map(shellQuote);
  const limit = PLAN_LINE_MAX - 4;
  const text = label + (raw ?? quoted.join(" "));
  if (full || width(text) <= limit) return [text];
  const lines: string[] = [];
  let line = label.trimEnd();
  for (const word of quoted) {
    if (width(line) + width(word) + 3 > limit) {
      lines.push(line + " \\");
      line = "  " + word;
    } else line += " " + word;
  }
  return [...lines, line];
}

/** The steps of one quota or failed block: record the limit, reselect, then hand off and record. */
function reselect(
  pdir: string,
  assignments: readonly Observation[],
  alert: Observation,
  full: boolean,
  opts: RecoveryOptions,
): string[] {
  const reset = alert.reset_at === undefined ? "" : ` (reset ${alert.reset_at})`;
  const quota = alert.classification === "quota";
  const codex = alert.harness === "codex";
  const assetsArgs = opts.assets === undefined ? [] : ["--assets", opts.assets];
  const exhaust = ["orch.py", "exhaust", "<provider>", "<error>", ...assetsArgs];
  const select = ["orch.py", "select", "--role", "<role>", "--complexity", "<complexity>"];
  select.push("--risk", "<risk>", "--available", "<available>", "--ref", alert.item, ...assetsArgs);
  const steps = [
    quota
      ? `confirm the worker is still stopped on quota${reset}. Re-select with the command below`
      : "confirm the worker is still stopped. If the failure reports quota, record the limit and prefer an in-place switch",
    "If the quota stop is unrecorded, fill <provider> with the provider instance and <error> with the run error.",
    "Run exhaust before selecting, or omit the exhausted pairs from <available>.",
    ...command("Exhaust: ", exhaust, full),
    ...command("Select: ", select, full),
    "Fill <role>, <complexity>, and <risk> from the dispatch. Fill <available> with discovery's comma-separated " +
      "provider:model pairs or @file. Carry over dispatch-specific flags and follow select's action.",
    ...(codex
      ? [
          "After an in-place Codex selection, resume the same ID from its original working directory with --model, model_reasoning_effort and service_tier from select.",
          "Apply the selected option through this harness. If none can continue this session, follow the selection action.",
        ]
      : [
          quota
            ? `If select permits a switch in place, switch the worker to the selected model and send ${CONTINUE}`
            : `If the failure reports quota and select permits a switch in place, switch the worker and send ${CONTINUE}`,
        ]),
    "If select permits a launch and a new thread is needed, relaunch the assignment using the handoff below.",
    "After relaunch, fill <worker-id> from Worker ID and <new-id> and <harness> from the replacement.",
  ];
  for (const assignment of full ? assignments : assignments.slice(0, CAP)) {
    const target = join(pdir, assignment.plan + ".md");
    const handoff = itemCommandWords(
      target,
      assignment.item,
      "handoff",
      ["--only", assignment.item],
      opts,
    );
    const record = itemCommandWords(
      target,
      assignment.item,
      undefined,
      ["--replace-thread=<worker-id>", "--thread=<new-id>", "--thread-harness=<harness>"],
      opts,
    );
    steps.push(...command("Handoff: ", handoff, full), ...command("Record: ", record, full));
  }
  if (!full && assignments.length > CAP)
    steps.push(
      more(assignments.length - CAP),
      "Find remaining assignments in data.plans from board --json (16 KB per page by default) and repeat their handoff and replacement.",
      "Use --repo OWNER/REPO to scope the search and --exceptions for exception-only scans.",
      "Keep the same filters and pass --cursor <next_cursor> until next_cursor is null or absent. Restart without --cursor if it is stale.",
    );
  return steps;
}

function recovery(
  pdir: string,
  assignments: readonly Observation[],
  alert: Observation,
  full: boolean,
  opts: RecoveryOptions,
): string[] {
  const kind = alert.classification;
  const target = join(pdir, alert.plan + ".md");
  if (kind === "no-thread") {
    const words = itemCommandWords(
      target,
      alert.item,
      undefined,
      ["--thread=<id>", "--thread-harness=<harness>"],
      opts,
    );
    return ["fill <id> and <harness> from the dispatch", ...command("Run: ", words, full)];
  }
  if (kind === "cancelled") {
    const decision = "whether to keep the worker stopped or authorize a replacement";
    return [
      filled(alert.owning_thread)
        ? `decide ${decision}`
        : `ask the owning orchestrator ${decision}`,
    ];
  }
  if (kind === "self-assigned") {
    const words = itemCommandWords(target, alert.item, undefined, ["--state", "<state>"], opts);
    return [
      "reconcile the item with its next milestone; no child result to collect",
      ...command("Run: ", words, full),
    ];
  }
  if (kind === "finished-unreported" || kind === "not open") {
    const step =
      kind === "not open"
        ? "confirm the outcome and update the item"
        : "collect the worker's result and fill <state> with the resulting plan state";
    const words = itemCommandWords(target, alert.item, undefined, ["--state", "<state>"], opts);
    return [step, ...command("Run: ", words, full)];
  }
  if (kind !== "quota" && kind !== "failed") {
    if (alert.harness === "codex") {
      const tid = alert.thread ?? "";
      const words = ["codex", "exec", "resume", "-c", 'service_tier="<tier>"', tid, CONTINUE_TEXT];
      const raw = `codex exec resume -c 'service_tier="<tier>"' ${shellQuote(tid)} ${CONTINUE}`;
      return [
        "confirm the turn is idle and resume from its original working directory",
        "Fill <tier> with the current service_tier from orch.py select.",
        ...command("Run: ", words, full, raw),
        "Close stdin with < /dev/null for a headless continuation.",
      ];
    }
    return [`resume the worker with ${CONTINUE}`];
  }
  return reselect(pdir, assignments, alert, full, opts);
}

function block(
  pdir: string,
  assignments: readonly Observation[],
  full: boolean,
  opts: RecoveryOptions,
): string[] {
  const alert = assignments[0];
  if (alert === undefined) return [];
  let location = `${shown(alert.plan, 60)}/${alert.item}`;
  if (assignments.length > 1) location += ` (+${assignments.length - 1} assignments)`;
  const evidence =
    alert.classification === "stalled"
      ? ` (last activity ${alert.last_activity_at}; limit ${alert.stall_minutes} min)`
      : "";
  const [first, ...steps] = recovery(pdir, assignments, alert, full, opts);
  const head =
    alert.classification === "not open"
      ? `  ${location} | not open: ${first}`
      : `  ${alert.classification}${evidence} for ${location}: ${first}`;
  const ids: string[] = [];
  for (const { thread } of assignments)
    if (filled(thread) && !ids.includes(thread)) ids.push(thread);
  const workers = (full ? ids : ids.slice(0, CAP)).map((id) => "Worker ID: " + id);
  if (!full && ids.length > CAP) workers.push(more(ids.length - CAP));
  return [head, ...[...workers, ...steps].map((line) => "    " + line)];
}

/** `_print_conversation_groups`: the claimed blocks by owner, and what stays unclaimed. */
export function recoveryLines(
  pdir: string,
  selected: readonly SelectedBlock[],
  alerts: readonly Observation[],
  claimed: Readonly<Record<string, string>>,
  day: string,
  full = false,
  mine?: string,
  opts: RecoveryOptions = {},
): string[] {
  const pending = new Map<string | null, Set<string>>();
  for (const alert of alerts) {
    if (filled(mine) && alert.owning_thread !== mine) continue;
    const key = claimKey(alert);
    if (Object.hasOwn(claimed, key) && claimed[key] === day) continue;
    const keys = pending.get(alert.owning_thread) ?? new Set<string>();
    pending.set(alert.owning_thread, keys.add(key));
  }
  const owners: (string | null)[] = [];
  for (const { owner } of selected) if (!owners.includes(owner)) owners.push(owner);
  const lines: string[] = [];
  for (const owner of owners) {
    const blocks = selected.filter((entry) => entry.owner === owner);
    lines.push(`orchestrator: ${filled(owner) ? owner : "unassigned"}`);
    for (const { assignments } of blocks) lines.push(...block(pdir, assignments, full, opts));
    const overflow = (pending.get(owner)?.size ?? 0) - blocks.length;
    if (overflow > 0) lines.push("  " + more(overflow));
    lines.push(
      filled(mine)
        ? "  action: follow these recovery steps"
        : filled(owner)
          ? `  action: send these steps to ${shellQuote(owner)}`
          : "  action: add Owner thread: <id> to each listed plan with its orchestrator's ID and rerun tick",
    );
  }
  if (pending.size > owners.length) lines.push(more(pending.size - owners.length));
  return lines;
}
