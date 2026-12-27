import { refuse } from "../../commands-ledger/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow, guarded, handled, type CommandResult } from "../shared/result.ts";
import {
  ledgerAt,
  ledgerBeside,
  sealParts,
  stampOf,
  writeWithHost,
  type LedgerMutationEnv,
} from "./common.ts";
import { logFriction, logRevert } from "./friction.ts";
import { logAssets, namedLedger, providerInstance, type LogAssets } from "./log-assets.ts";
import {
  attemptFor,
  itemOf,
  refForm,
  type Attempt,
  type Item,
  type Keys,
  type Row,
  type Seen,
} from "./log-item.ts";
import { receiptOf, refuseRun, type Receipt } from "./log-receipt.ts";
import {
  git,
  logCheckout,
  logCheckoutRepo,
  repoOf,
  type LogCheckout,
  type Where,
} from "./log-repo.ts";
import { parseLog, text, type Flags, type Spec } from "./log-text.ts";

export type { LedgerMutationEnv } from "./common.ts";

const CORE = ["complexity", "risk", "provider", "model", "effort"] as const;
const SURFACES = ["subagent", "conversation"];
const LOG: Spec = {
  command: "log",
  valued: {
    "--event": ["select", "complete", "friction", "revert"],
    "--pr-head": null,
    "--revert-sha": null,
    "--ref": null,
    "--note": null,
    "--category": null,
    "--severity": null,
    "--issue": null,
    "--repo": null,
    "--repo-dir": null,
    "--complexity": ["trivial", "standard", "hard", "frontier"],
    "--risk": ["low", "medium", "high"],
    "--provider": null,
    "--model": null,
    "--effort": null,
    "--reviewer": null,
    "--outcome": ["ok", "rework", "failed", "quota", "stall"],
    "--findings": null,
    "--unflagged": null,
    "--role": ["implementer", "reviewer", "orchestrator"],
    "--surface": SURFACES,
    "--failure-class": [
      "quota",
      "rate-limit",
      "infra",
      "refusal",
      "context-cap",
      "tool",
      "unknown",
    ],
    "--now": null,
    "--run-id": null,
    "--rubric": null,
    "--service-tier": null,
    "--effective": null,
    "--ledger": null,
    "--component": null,
  },
  switches: ["--ui", "--provisional", "--unlinked"],
  exclusive: [["--issue", "--unlinked"]],
  required: [],
};
const COUNT = pythonRegex(String.raw`^(?:0|[1-9][0-9]{0,8})\Z`);
const COMMIT = pythonRegex(String.raw`^[0-9a-f]{40}(?:[0-9a-f]{24})?\Z`);
const printable = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);
const MANAGED = pythonRegex(String.raw`^orch-[0-9a-f]{24}\Z`);
const MULTIPLIER = pythonRegex(String.raw`"quota_multiplier"\s*:\s*1\s*[,}]`);
/** The outcomes Python wants a `--failure-class` for. */
const FAILURES = ["failed", "quota", "stall"];

function count(value: string): number | null {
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

/** A row without a selection to anchor it must name every selection flag, or refuses like Python. */
function requireSelection(flags: Flags, event: string, ref: string): void {
  if (event === "complete" && ref !== "") return;
  const missing = CORE.filter((name) => !flags.has(`--${name}`)).map((name) => `--${name}`);
  if (missing.length === 0) return;
  if (event === "select")
    refuse(`rerun log with ${missing.join(", ")}`, `error: select requires ${missing.join(", ")}`);
  refuse("pass --ref <item> or all selection flags for an unreferenced complete");
}

const truthy = (value: unknown): boolean =>
  value !== undefined && value !== null && value !== false && value !== 0 && value !== "";

/** A selection value `complete` takes from its select: printable text only, else Python copies it. */
function carried(prior: Row | undefined, key: string): string {
  const value = prior?.get(key);
  if (!truthy(value)) return "";
  return typeof value === "string" && printable.test(value) ? value : deferNow("select row text");
}

/** `_log_attempt_entry` inherits a `rubric` only when it is a mapping. */
function rubricOf(prior: Row | undefined): object | undefined {
  const rubric = prior?.get("rubric");
  return typeof rubric === "object" && rubric !== null && !Array.isArray(rubric)
    ? rubric
    : undefined;
}

/** What the port copies from a select; a row that carries more (tiers, identity) defers. */
function checkSelect({ row, line }: Seen, own: object, role: string): void {
  const tier = row.get("service_tier");
  const identity = row.get("ref_identity");
  const rubric = rubricOf(row);
  if (
    (tier !== undefined && tier !== "default") ||
    (row.has("quota_multiplier") &&
      (row.get("quota_multiplier") !== 1 || !MULTIPLIER.test(line))) ||
    (identity !== undefined && JSON.stringify(identity) !== JSON.stringify(own)) ||
    // Python copies the mapping: one JSON writes differently from the stored text defers.
    (rubric !== undefined &&
      (!printable.test(JSON.stringify(rubric)) ||
        !line.includes(`"rubric":${JSON.stringify(rubric)}`))) ||
    (role === "orchestrator" && truthy(row.get("effective")))
  )
    deferNow("select row carries more than the port copies");
}

/** The select a complete closes, only when the port can copy it faithfully. */
function attemptOf(
  real: string,
  flags: Flags,
  event: string,
  repo: string,
  item: Item,
  keys: Keys,
  repoKey: LogAssets["repoKey"],
): { item: Item; attempt: Attempt } {
  if (event !== "complete" || item.ref === "") return { item, attempt: {} };
  const role = text(flags, "--role") || "implementer";
  const { ref, attempt } = attemptFor(real, repo, keys, role, repoKey);
  if (attempt.select !== undefined) checkSelect(attempt.select, item.own, role);
  return { item: { ...item, ref }, attempt };
}

/** The row in `_log_attempt_entry` key order, followed by the keys the store adds. */
function rowOf(
  flags: Flags,
  ts: string,
  event: string,
  repo: string,
  item: Item,
  prior: Row | undefined,
  tail: Record<string, unknown>,
): string {
  const outcome = text(flags, "--outcome");
  const unflagged = count(text(flags, "--unflagged"));
  const failure = text(flags, "--failure-class");
  const kept = prior?.get("surface");
  const selection: [string, string][] = [];
  for (const name of CORE) {
    const value = text(flags, `--${name}`) || carried(prior, name);
    if (value !== "") selection.push([name, value]);
  }
  const row: Record<string, unknown> = {
    ts,
    event,
    repo,
    surface:
      text(flags, "--surface") ||
      (typeof kept === "string" && SURFACES.includes(kept) ? kept : "subagent"),
    ...Object.fromEntries(selection),
    ui: flags.has("--ui"),
    reviewer: text(flags, "--reviewer") || null,
    outcome: outcome || null,
    findings: count(text(flags, "--findings")),
  };
  if (flags.has("--provisional")) row.provisional = true;
  if (unflagged !== null) row.unflagged = unflagged;
  if (item.ref !== "") row.ref = item.ref;
  if (failure !== "") row.failure_class = failure;
  // A select's stored identity is copied; `checkSelect` defers unless it is this ref's own.
  if (event === "complete" && prior !== undefined)
    row.ref_identity = prior.has("ref_identity") ? item.own : item.inherited(item.ref);
  if (event === "complete" && prior === undefined) row.select_missing = true;
  return JSON.stringify({ ...row, ...tail }) + "\n";
}

/** Everything about the flags that Python would answer differently or read more state for. */
function precheck(flags: Flags, ref: string): void {
  const role = text(flags, "--role") || "implementer";
  if (role === "orchestrator" && MANAGED.test(ref)) deferNow("managed phase refs need Python");
}

function checkEventFlags(flags: Flags, env: LedgerMutationEnv, event: string): void {
  let action: string | undefined;
  if (event !== "revert" && (flags.has("--pr-head") || flags.has("--revert-sha")))
    deferNow("revert flag on an attempt");
  if (event !== "friction") {
    if (flags.has("--issue") || flags.has("--unlinked"))
      action = "use --issue or --unlinked with log --event friction";
    else if (flags.has("--component")) action = "use --component with log --event friction";
  }
  if (action !== undefined) {
    stampOf(flags, env);
    refuse(action);
  }
}

/** The row's keys from `role` to the tier: inherited rubric, anchored head, pool and run id. */
function identityOf(
  flags: Flags,
  env: Where,
  assets: LogAssets,
  event: string,
  role: string,
  prior: Row | undefined,
  { rubric: own, effective }: Receipt,
): Record<string, unknown> {
  const rubric = own ?? rubricOf(prior);
  const head = role === "implementer" ? checkoutHead(env) : undefined;
  const instance = instanceOf(assets, flags, event);
  const run = text(flags, "--run-id");
  return {
    role,
    ...(rubric === undefined ? {} : { rubric }),
    ...(head === undefined ? {} : { checkout_head: head }),
    ...(instance === undefined ? {} : { provider_instance: instance }),
    ...(effective === undefined ? {} : { effective }),
    ...(run === "" ? {} : { run_id: run }),
  };
}

/** A failed outcome without `--failure-class`: Python infers it for a quota and warns otherwise. */
function failureOf(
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

/** The warnings of a complete that has no select before it, or that repeats an earlier complete. */
function warningsOf(attempt: Attempt, ref: string, role: string): string[] {
  const warnings: string[] = [];
  if (attempt.select === undefined)
    warnings.push(`warning: complete for ${ref} (${role}) has no earlier select; run ledger-check`);
  const done = attempt.complete?.row.get("outcome");
  if (attempt.complete !== undefined && done !== "incomplete" && done !== "blocked-design") {
    if (typeof done !== "string" || !printable.test(done)) deferNow("complete outcome text");
    warnings.push(
      `warning: ${ref} (${role}) already has a complete for this attempt (outcome ${done}); history keeps the latest \u2014 log one complete per attempt, after the review gate`,
    );
  }
  return warnings;
}

/** A plain attempt names `--repo` and reads no select back, which a rotated ledger would hide. */
const plainAttempt = (flags: Flags, event: string, ref: string): boolean =>
  flags.has("--repo") && !(event === "complete" && ref !== "");

/** Only a select is stamped with the pool its provider belongs to. */
const instanceOf = (assets: LogAssets, flags: Flags, event: string): string | undefined =>
  event === "select" ? providerInstance(assets, text(flags, "--provider")) : undefined;

/**
 * `orch.py log --event select|complete|friction|revert`: one row appended to the ledger beside
 * the assets file, which is only read. A `--ref` is taken only as a plain item name or a number
 * (`#N`, `N`, `pr-N`), or on `complete` and `friction` a forge item (`forge-ref.ts`); Python strips
 * URL credentials and resolves every other spelling. A `complete` reads its select
 * back from the ledger. Split or rotated layouts, aliases, host identity setup and anything else
 * the port does not mirror defer before writing.
 */
export function runLogMutation(argv: readonly string[], env: LedgerMutationEnv): CommandResult {
  return guarded(() => {
    const flags = parseLog(LOG, argv, env.env);
    const outcome = text(flags, "--outcome");
    const event = text(flags, "--event") || (outcome === "" ? "select" : "complete");
    checkEventFlags(flags, env, event);
    // argparse rejects a bad integer before Python looks at the checkout.
    for (const name of ["--findings", "--unflagged"]) count(text(flags, name));
    const checked = logCheckout(text(flags, "--repo-dir"), env);
    const ref = text(flags, "--ref");
    if (event === "friction") return logFriction(flags, env, checked, refForm(flags, event, ref));
    if (checked === undefined) {
      stampOf(flags, env);
      return refuse("pass an existing checkout with --repo-dir");
    }
    const forge = refForm(flags, event, ref);
    if (event === "revert") return logRevert(flags, env, checked.root);
    return logAttempt(flags, env, checked, event, ref, forge);
  });
}

function logAttempt(
  flags: Flags,
  env: LedgerMutationEnv,
  checked: LogCheckout,
  event: string,
  ref: string,
  forge: ReturnType<typeof refForm>,
): CommandResult {
  const checkout = checked.root;
  precheck(flags, ref);
  const receipt = receiptOf(flags, env, event);
  const assets = logAssets(env.cwd, env.assetsPath, env.env, true);
  const explicit = text(flags, "--repo");
  const repo =
    explicit === "" && flags.has("--repo-dir")
      ? logCheckoutRepo(checkout, assets.repoKey)
      : repoOf(explicit, checkout, assets.repoKey);
  const ts = stampOf(flags, env);
  if (repo === undefined)
    return refuse(
      "set Repo-name in repo policy or pass --repo <canonical name>, then rerun log",
      "error: cannot derive a repository name from this worktree",
    );
  requireSelection(flags, event, ref);
  const ledger = namedLedger(text(flags, "--ledger"), env.cwd);
  const target =
    ledger === undefined
      ? ledgerBeside(assets, plainAttempt(flags, event, ref))
      : ledgerAt(assets, ledger);
  const given = itemOf(forge, checkout, checked.input, flags, repo, ref);
  const { item, attempt } = attemptOf(
    target.real,
    flags,
    event,
    repo,
    given.item,
    given.keys,
    assets.repoKey,
  );
  const prior = attempt.select?.row;
  if (receipt.badRun !== undefined) return refuseRun(receipt.badRun);
  const role =
    text(flags, "--role") ||
    (event === "complete" && prior === undefined ? "unknown" : "implementer");
  const failure = failureOf(flags, item.ref, role);
  const tail = {
    ...identityOf(flags, checkout, assets, event, role, prior, receipt),
    service_tier: receipt.tier,
    quota_multiplier: receipt.multiplier,
    ...failure.inferred,
    ...(ref !== "" && prior === undefined ? { ref_identity: item.own } : {}),
  };
  const seal = sealParts(env);
  const warnings = event === "complete" && ref !== "" ? warningsOf(attempt, item.ref, role) : [];
  writeWithHost(
    target,
    (host) =>
      rowOf(flags, ts, event, repo, item, prior, {
        ...tail,
        host_id: host,
        idempotency_key: seal.key,
        skill_version: seal.version,
      }),
    env,
  );
  const logged = `logged ${event} (${repo}) -> ${text(flags, "--ledger") || target.ledger}`;
  return handled(0, [...failure.warnings, ...warnings, ...failure.notes, logged]);
}
