import { realpathSync } from "node:fs";
import { resolve } from "node:path";

import { aliasRepo, repoAliases } from "../commands/landing/identity.ts";
import { repoOf, toplevel } from "../commands/ledger/log-repo.ts";
import { ledgerLines } from "../commands/ledger/reader.ts";
import { parseJson } from "../commands/selection/io.ts";
import { preference } from "../core/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import type { Accepted } from "./receipt-lookup.ts";
import { deferNow, type DispatchEnv } from "./result.ts";

const ASCII = pythonRegex(String.raw`^[\x00-\x7f]*\Z`);
const PLAIN_REF = pythonRegex(String.raw`^#?[A-Za-z0-9](?:[A-Za-z0-9._-]{0,61}[A-Za-z0-9._])?\Z`);
const SHORT_NUMBER = pythonRegex(String.raw`^(?:pr[-_]|#)?0*([1-9][0-9]*|0)\Z`, "i");
const SCOPE_REFUSAL = "pass the same --ref and repository used for select";

const ignoredEvent = (entry: Record<string, unknown>): boolean =>
  entry.event === "gate" ||
  entry.event === "usage" ||
  entry.event === "quota-sample" ||
  entry.component === "skill:agent-orchestration";

const isPlainReceiptRow = (entry: Record<string, unknown>, runId: unknown): boolean => {
  if (entry.event !== "select-receipt" || entry.run_id !== runId) return false;
  if (entry.cap_decision !== undefined || entry.blocking === true) return false;
  const identity = entry.ref_identity;
  if (identity === undefined) return true;
  return (
    typeof identity === "object" &&
    identity !== null &&
    !Array.isArray(identity) &&
    (identity as Record<string, unknown>).kind === "unverified"
  );
};

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap(strings);
}

function refMatcher(ref: string): (label: string) => boolean {
  const digits = SHORT_NUMBER.exec(ref)?.[1];
  if (digits !== undefined) {
    const spelled = pythonRegex(String.raw`(?<![0-9])0*${digits}(?![0-9])`);
    return (label) => spelled.test(label);
  }
  const stem = (ref.startsWith("#") ? ref.slice(1) : ref).toLowerCase();
  return (label) => label.toLowerCase().includes(stem);
}

function scanScopeLedger(ledger: string, receiptRunId: unknown, ref: string): void {
  const matches = refMatcher(ref);
  for (const { text } of ledgerLines(ledger, {})) {
    const entry = parseJson(text) as Record<string, unknown> | null;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry))
      deferNow("ledger line needs Python");
    if (entry.event === "identity-correction") deferNow("identity corrections need Python");
    if (ignoredEvent(entry) || isPlainReceiptRow(entry, receiptRunId)) continue;
    if (entry.ref !== undefined && entry.ref !== null && typeof entry.ref !== "string")
      deferNow("ledger ref needs Python");
    const labels = [...strings(entry.ref), ...strings(entry.ref_identity)];
    if (labels.some((label) => !ASCII.test(label) || label.includes("%")))
      deferNow("ledger label needs Python");
    if (labels.some(matches)) deferNow("other rows name the requested item");
  }
}

function checkShorthandScope(
  ref: string,
  accepted: Accepted,
  env: DispatchEnv,
): string | undefined {
  const { row, assets, ledger } = accepted;
  if (row.exact_shorthand !== true) return undefined;
  if (!PLAIN_REF.test(ref)) deferNow("ref spelling needs Python");
  if ((row.base ?? null) !== null || (row.head ?? null) !== null) deferNow("a final range receipt");
  if (row.role === "orchestrator") deferNow("orchestrator receipt");
  if (preference(assets, "review.repo_transfers") !== undefined) deferNow("repository transfers");
  const vars = env.env ?? deferNow("no environment");
  if (Object.keys(vars).some((name) => name.startsWith("GIT_")))
    deferNow("git environment needs Python");
  if (!ASCII.test(env.cwd) || !ASCII.test(env.repoRoot)) deferNow("non-ASCII checkout path");
  const where = { cwd: env.cwd, env: vars };
  const top = toplevel(where);
  if (
    realpathSync.native(top ?? resolve(env.cwd)) !==
    realpathSync.native(resolve(env.cwd, env.repoRoot))
  )
    deferNow("checkout root needs Python");
  scanScopeLedger(ledger, row.run_id, ref);
  if (row.ref !== ref) return SCOPE_REFUSAL;
  const aliases = repoAliases(assets);
  const alias = (name: string): string => aliasRepo(name, aliases) ?? name;
  return repoOf("", where, alias) === row.repo ? undefined : SCOPE_REFUSAL;
}

export function shorthandScope(
  ref: string,
  accepted: Accepted,
  env: DispatchEnv,
): string | undefined {
  try {
    return checkShorthandScope(ref, accepted, env);
  } catch (error) {
    return deferNow(error instanceof Error ? error.message : "shorthand scope needs Python");
  }
}
