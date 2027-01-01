// The ledger row of a `log` attempt, in Python's key order, and the notes a failed outcome adds.
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";
import { providerInstance, type LogAssets } from "./log-assets.ts";
import { tieredRowLine, type Tier } from "./log-fast.ts";
import type { Item, Row } from "./log-item.ts";
import type { Receipt } from "./log-receipt.ts";
import { git, type Where } from "./log-repo.ts";
import type { Rungs } from "./log-rungs.ts";
import { carried, CORE, rubricOf } from "./log-select.ts";
import { text, type Flags } from "./log-text.ts";

const SURFACES = ["subagent", "conversation"];
const COUNT = pythonRegex(String.raw`^(?:0|[1-9][0-9]{0,8})\Z`);
const COMMIT = pythonRegex(String.raw`^[0-9a-f]{40}(?:[0-9a-f]{24})?\Z`);
/** The outcomes Python wants a `--failure-class` for. */
const FAILURES = ["failed", "quota", "stall"];

function addHandback(row: Record<string, unknown>, flags: Flags): void {
  if (flags.has("--handback")) row.handback = true;
}

export function count(value: string): number | null {
  if (value === "") return null;
  return COUNT.test(value) ? Number(value) : deferNow("integer text");
}

/** `_anchor_implementer`: HEAD of the checkout, only where git resolves it. */
function checkoutHead(env: Where): string | undefined {
  const argv = [
    "--no-replace-objects",
    "rev-parse",
    "--verify",
    "--end-of-options",
    "HEAD^{commit}",
  ];
  const head = git(env, argv);
  return head.code === 0 && COMMIT.test(head.stdout.trim()) ? head.stdout.trim() : undefined;
}

/** The row in `_log_attempt_entry` key order, followed by the keys the store adds. */
export function rowOf(
  flags: Flags,
  ts: string,
  event: string,
  repo: string,
  item: Item,
  prior: Row | undefined,
  fallback: string,
  tail: {
    selection: Record<string, unknown>;
    tier: Tier;
    outcome: Record<string, unknown>;
  },
): string {
  const outcome = text(flags, "--outcome");
  const unflagged = count(text(flags, "--unflagged"));
  const failure = text(flags, "--failure-class");
  const kept = prior?.get("surface");
  const selection: [string, string][] = [];
  for (const name of CORE) {
    const flag = `--${name}`;
    if (flags.has(flag)) selection.push([name, text(flags, flag)]);
    else {
      const value = carried(prior, name);
      if (value !== "") selection.push([name, value]);
    }
  }
  const row: Record<string, unknown> = {
    ts,
    event,
    repo,
    surface:
      text(flags, "--surface") ||
      (typeof kept === "string" && SURFACES.includes(kept) ? kept : fallback),
    ...Object.fromEntries(selection),
    ui: flags.has("--ui"),
    reviewer: text(flags, "--reviewer") || null,
    outcome: outcome || null,
    findings: count(text(flags, "--findings")),
  };
  addHandback(row, flags);
  const rule = text(flags, "--surface-rule");
  if (rule !== "") row.surface_rule = rule;
  if (flags.has("--provisional")) row.provisional = true;
  if (unflagged !== null) row.unflagged = unflagged;
  if (item.ref !== "") row.ref = item.ref;
  if (failure !== "") row.failure_class = failure;
  // A select's stored identity is copied; `checkSelect` defers unless it is this ref's own.
  if (event === "complete" && prior !== undefined)
    row.ref_identity = prior.has("ref_identity") ? item.own : item.inherited(item.ref);
  if (event === "complete" && prior === undefined) row.select_missing = true;
  return tieredRowLine({ ...row, ...tail.selection }, tail.tier, tail.outcome);
}

/** The row's keys from `role` to the tier: inherited rubric, anchored head, pool and run id. */
export function identityOf(
  flags: Flags,
  env: Where,
  assets: LogAssets,
  event: string,
  role: string,
  prior: Row | undefined,
  { rubric: own }: Receipt,
  { requested, effective }: Rungs,
): Record<string, unknown> {
  const rubric = own ?? rubricOf(prior);
  const head = role === "implementer" ? checkoutHead(env) : undefined;
  const instance =
    event === "select" ? providerInstance(assets, text(flags, "--provider")) : undefined;
  const run = text(flags, "--run-id");
  return {
    role,
    ...(rubric === undefined ? {} : { rubric }),
    ...(head === undefined ? {} : { checkout_head: head }),
    ...(instance === undefined ? {} : { provider_instance: instance }),
    ...(requested === undefined ? {} : { requested }),
    ...(effective === undefined ? {} : { effective }),
    ...(run === "" ? {} : { run_id: run }),
  };
}

/** A failed outcome without `--failure-class`: Python infers it for a quota and warns otherwise. */
export function failureOf(
  flags: Flags,
  ref: string,
  role: string,
): { warnings: string[]; notes: string[]; inferred: Record<string, string> } {
  const outcome = text(flags, "--outcome");
  const given = text(flags, "--failure-class") !== "";
  if (given || !FAILURES.includes(outcome)) return { warnings: [], notes: [], inferred: {} };
  if (outcome === "quota") {
    const note = "note: inferred --failure-class quota from --outcome quota";
    return { warnings: [], notes: [note], inferred: { failure_class: "quota" } };
  }
  const who = role === "unknown" ? "<role>" : role;
  const warning = `warning: --outcome ${outcome} logged without --failure-class; rerun orch.py failure "<error>" --ref ${ref || "<ref>"} --role ${who} --repo <item checkout> for the flags`;
  return { warnings: [warning], notes: [], inferred: {} };
}
