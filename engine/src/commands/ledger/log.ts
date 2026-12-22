import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";

import { parseFlags, text, type Flags, type Spec } from "../../commands-ledger/argv.ts";
import { refuse, type LedgerEnv } from "../../commands-ledger/types.ts";
import { ASSETS_ENV, gitEnv, runGit, spawnTextExec } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow, guarded, handled, type CommandResult } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";
import { flagStamp, localStamp } from "./clock.ts";
import { AppendFailed, appendLine, hostId, ledgerPath } from "./store.ts";

export type LedgerMutationEnv = LedgerEnv & {
  /** The caller's environment: HOME, XDG_STATE_HOME, AO_HOST_ID, the assets variable, GIT_*. */
  env: Readonly<Record<string, string | undefined>>;
  /** `metadata.version` of the installed SKILL.md, or "unknown" when it cannot be read. */
  skillVersion: string;
  /** Wall clock for a row without `--now`. */
  now?: () => Date;
  /** fsync every appended row (default true); Python's direct path never syncs. */
  durable?: boolean;
};

const CORE = ["complexity", "risk", "provider", "model", "effort"] as const;
const LOG: Spec = {
  command: "log",
  valued: {
    "--event": ["select", "complete"],
    "--repo": null,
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
    "--surface": ["subagent", "conversation"],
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
  },
  switches: ["--ui", "--provisional"],
  required: [],
};
const REPO = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\Z`);
const COUNT = pythonRegex(String.raw`^(?:0|[1-9][0-9]{0,8})\Z`);
const VERSION = pythonRegex(String.raw`^(?:[0-9]+\.[0-9]+\.[0-9]+|unknown)\Z`);
const COMMIT = pythonRegex(String.raw`^[0-9a-f]{40}(?:[0-9a-f]{24})?\Z`);

function count(value: string): number | null {
  if (value === "") return null;
  return COUNT.test(value) ? Number(value) : deferNow("integer text");
}

/** `_anchor_implementer`: HEAD of the checkout, only where git resolves it. */
function checkoutHead(env: LedgerMutationEnv): string | undefined {
  const kept = gitEnv(env.env);
  if (Object.keys(env.env).some((name) => name.startsWith("GIT_") && !(name in kept)))
    deferNow("GIT_* variables need Python");
  const argv = [
    "--no-replace-objects",
    "rev-parse",
    "--verify",
    "--end-of-options",
    "HEAD^{commit}",
  ];
  const head = runGit(spawnTextExec, argv, { cwd: env.cwd, env: env.env });
  return head.code === 0 && COMMIT.test(head.stdout.trim()) ? head.stdout.trim() : undefined;
}

/** The assets file must be absent: a present one carries layout, policy and instance limits. */
function assetsBeside(env: LedgerMutationEnv): string {
  const assets = resolve(env.cwd, env.assetsPath);
  if (env.assetsPath.startsWith("~") || env.assetsPath.startsWith("//") || !isAbsent(assets))
    deferNow("assets present or unreadable");
  return assets;
}

/** A row without a selection to anchor it must name every selection flag, or refuses like Python. */
function requireSelection(flags: Flags, event: string): void {
  const missing = CORE.filter((name) => !flags.has(`--${name}`)).map((name) => `--${name}`);
  if (missing.length === 0) return;
  if (event === "select")
    refuse(`rerun log with ${missing.join(", ")}`, `error: select requires ${missing.join(", ")}`);
  refuse("pass --ref <item> or all selection flags for an unreferenced complete");
}

function stampOf(flags: Flags, env: LedgerMutationEnv): string {
  const given = text(flags, "--now");
  if (given !== "" && (env.env[ASSETS_ENV] ?? "") === "")
    deferNow("--now without an explicit ledger location");
  if (given !== "") return flagStamp(given);
  // The local wall-clock offset comes from this process's zone, so the caller's `TZ` must match it.
  if (env.env.TZ !== process.env.TZ) deferNow("TZ differs from process TZ");
  return localStamp(env.now?.() ?? new Date());
}

/** The row in `_log_attempt_entry` key order, followed by the keys the store adds. */
function rowOf(flags: Flags, ts: string, event: string, tail: Record<string, unknown>): string {
  const outcome = text(flags, "--outcome");
  const unflagged = count(text(flags, "--unflagged"));
  const failure = text(flags, "--failure-class");
  const row: Record<string, unknown> = {
    ts,
    event,
    repo: text(flags, "--repo"),
    surface: text(flags, "--surface") || "subagent",
    ...Object.fromEntries(CORE.map((name) => [name, text(flags, `--${name}`)])),
    ui: flags.has("--ui"),
    reviewer: text(flags, "--reviewer") || null,
    outcome: outcome || null,
    findings: count(text(flags, "--findings")),
  };
  if (flags.has("--provisional")) row.provisional = true;
  if (unflagged !== null) row.unflagged = unflagged;
  if (failure !== "") row.failure_class = failure;
  if (event === "complete") row.select_missing = true;
  return JSON.stringify({ ...row, ...tail }) + "\n";
}

/**
 * `orch.py log --event select|complete` without `--ref`: one row appended to the ledger next to
 * an absent assets file. Anything that reads the ledger, assets, plans or policy, derives the
 * repository, or touches layout, rotation or host identity setup defers before writing.
 */
export function runLogMutation(argv: readonly string[], env: LedgerMutationEnv): CommandResult {
  return guarded(() => {
    const flags = parseFlags(LOG, argv);
    const outcome = text(flags, "--outcome");
    const event = text(flags, "--event") || (outcome === "" ? "select" : "complete");
    if (!REPO.test(text(flags, "--repo"))) deferNow("repository name needs the derivation rules");
    if (["failed", "quota", "stall"].includes(outcome) && text(flags, "--failure-class") === "")
      deferNow("failure class is inferred or warned about");
    count(text(flags, "--findings"));
    count(text(flags, "--unflagged"));
    const assets = assetsBeside(env);
    requireSelection(flags, event);
    const ts = stampOf(flags, env);
    const ledger = join(dirname(assets), "ledger.jsonl");
    const real = ledgerPath(ledger);
    const host = hostId(env.env);
    if (!VERSION.test(env.skillVersion)) deferNow("skill version needs Python");
    const role = text(flags, "--role") || (event === "complete" ? "unknown" : "implementer");
    const head = role === "implementer" ? checkoutHead(env) : undefined;
    const tail = {
      role,
      ...(head === undefined ? {} : { checkout_head: head }),
      service_tier: "default",
      quota_multiplier: 1,
      host_id: host,
      idempotency_key: randomUUID().replaceAll("-", ""),
      skill_version: env.skillVersion,
    };
    try {
      appendLine(real, rowOf(flags, ts, event, tail), env.env, env.durable !== false);
    } catch (error) {
      if (!(error instanceof AppendFailed)) throw error;
      return handled(
        1,
        [],
        `error: ${error.message}\naction: inspect ${ledger} before any rerun\n`,
      );
    }
    return handled(0, [`logged ${event} (${text(flags, "--repo")}) -> ${ledger}`]);
  });
}
