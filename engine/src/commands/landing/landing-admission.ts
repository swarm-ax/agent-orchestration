import { isAscii, isPrintable, shellQuote } from "../../commands-dispatch/pycompat.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import type { Entry } from "../review/ledger-read.ts";
import { defer } from "../review/node-round-helpers.ts";
import { capRefKey } from "../review/review-rows.ts";
import { reviewRow } from "../review/row-types.ts";
import {
  given,
  optStr,
  orchCommand,
  type LandArgs,
  opaqueAuthority,
  parseForgeItem,
  repoKey,
  suspiciousRepo,
  HOLD,
} from "./entry.ts";
import { discover } from "./ledger-witnesses.ts";

type Row = Readonly<Record<string, unknown>>;
const blocking = new Set(["findings", "blocking", "blocked", "fail", "failed", "redesign"]);
const ordinary = new Set([
  "select",
  "select-receipt",
  "dispatch-check",
  "handback-receipt",
  "friction",
  "implementation",
  "review-round",
]);

function exempt(row: Row): boolean {
  const findings = row["findings"];
  // orch_identity_scope_io._is_blocking_row uses identity, not Python truthiness.
  return (
    row["event"] === "implementation" &&
    row["blocking"] !== true &&
    !given(row, "disputed_authorship") &&
    !given(row, "author_conflict") &&
    !blocking.has((optStr(row, "result") ?? "").toLowerCase()) &&
    !(Array.isArray(findings) && findings.length > 0)
  );
}

function checkLocal(row: Row, ref: string): void {
  const project = optStr(row, "repo");
  const identity = row["ref_identity"] as Row | null | undefined;
  if ((project ?? "").trim() === "" || !ordinary.has(optStr(row, "event") ?? ""))
    defer("unnamed landing row format");
  if (
    identity !== undefined &&
    (identity?.["version"] !== 1 ||
      identity["kind"] !== "local" ||
      identity["local_id"] !== ref ||
      identity["namespace"] !== project ||
      given(identity, "proof"))
  )
    defer("unnamed landing identity format");
  if (["candidate_parent", "moved_from", "rehomed_from", "cap_decision"].some((k) => given(row, k)))
    defer("unnamed landing identity evidence");
}

function telemetry(raw: Entry[1]): boolean {
  const event = raw.get("event");
  return (
    event === "usage" ||
    event === "gate" ||
    event === "quota-sample" ||
    raw.get("component") === "skill:agent-orchestration"
  );
}

/** A stored identity that only repeats the row's own local label and project. */
function selfIdentity(row: Row): boolean {
  const id = row["ref_identity"] as Row | null | undefined;
  if (id === undefined) return true;
  const { ref, repo } = row;
  return (
    typeof id === "object" &&
    id !== null &&
    !Array.isArray(id) &&
    typeof ref === "string" &&
    typeof repo === "string" &&
    repo.trim() !== "" &&
    Object.keys(id).length === 4 &&
    id["version"] === 1 &&
    id["kind"] === "local" &&
    id["local_id"] === ref &&
    id["namespace"] === repo
  );
}

// Python matches a ranged local plan to the change before any policy hold.
const rangedImplementation = (raw: Entry[1]): boolean =>
  raw.get("event") === "implementation" && (raw.has("base") || raw.has("head"));

/** Whether a row can name the forge item `raw` under any spelling; unreadable rows count. */
function witness(raw: Entry[1], forge: string, itemId: string): boolean {
  if (telemetry(raw) && !raw.has("ref_identity")) return false;
  if (raw.get("event") === "identity-correction" || rangedImplementation(raw)) return true;
  const row: Row = reviewRow(raw, { allowFloat: true });
  const links = row["linked_issues"] ?? [];
  if (!Array.isArray(links) || links.length > 0 || !selfIdentity(row)) return true;
  const key = row["ref"];
  return key !== undefined && key !== null && spellsItem(key, forge, itemId);
}

/** Whether a stored label can name the forge item; a label this reader cannot split counts. */
function spellsItem(key: unknown, forge: string, itemId: string): boolean {
  if (typeof key !== "string" || !isAscii(key) || !isPrintable(key)) return true;
  if (key === "" || key.trim() !== key || key.includes("%") || opaqueAuthority(key)) return true;
  if (capRefKey(key) === capRefKey(cleanRef(forge))) return true;
  const { items, spells } = discover(key, {});
  return items.has(itemId) || spells.has(forge) || spells.has(cleanRef(forge) ?? "");
}

/**
 * A numbered forge ref is modelled only for a read-only plan over a ledger that cannot name it.
 * The local-ref rules of `needsProject` do not read its other spellings.
 */
function forgeAdmission(a: LandArgs, raw: string, entries: readonly Entry[]): null {
  const itemId = parseForgeItem(raw)?.itemId ?? "";
  // The cap key drops leading zeros, so it repeats only a canonical positive number.
  const canonical = itemId !== "0" && capRefKey(cleanRef(raw)) === "PR-" + itemId;
  // `cleanRef` cuts a label at 64 characters.
  if (!given(a, "plan") || !canonical || raw.length >= 64) return defer("unnamed landing ref");
  if (entries.some(([, row]) => witness(row, raw.toLowerCase(), itemId)))
    return defer("unnamed landing forge witness");
  return null;
}

function isDuplicateRun(row: Row, seenRuns: Set<string>): boolean {
  if (given(row, "amends") || given(row, "amendment_of")) return true;
  const runId = optStr(row, "run_id");
  if (runId === undefined || runId.trim() === "") return true;
  if (seenRuns.has(runId)) return true;
  seenRuns.add(runId);
  return false;
}

const hasRange = (event: unknown, row: Row): boolean =>
  (event === "implementation" || event === "review-round") &&
  (given(row, "base") || given(row, "head"));

function needsProject(
  entries: readonly Entry[],
  ref: string,
  limit: number,
): { readonly unresolved: boolean; readonly spendLimit: boolean; readonly singleProject: boolean } {
  let unresolved = false;
  let rounds = 0;
  let duplicateRun = false;
  const seenRuns = new Set<string>();
  const projects = new Set<string>();
  for (const [, raw] of entries) {
    if (telemetry(raw)) continue;
    const event = raw.get("event");
    if (event === "identity-correction") defer("landing identity correction");
    const key = raw.get("ref");
    if (key === undefined || key === null) continue;
    if (typeof key !== "string") return defer("landing ref format");
    if (capRefKey(key) !== capRefKey(ref)) continue;
    if (key !== ref) defer("unnamed landing ref spelling");
    const row = reviewRow(raw, { allowFloat: true });
    checkLocal(row, ref);
    // Commit presence, tree equivalence and lineage can establish a project via H4.
    if (hasRange(event, row)) defer("unnamed landing range evidence");
    if (event === "review-round") {
      if (isDuplicateRun(row, seenRuns)) duplicateRun = true;
      rounds += 1;
    }
    const project = optStr(row, "repo") ?? "";
    if (project.trim() !== "") projects.add(project);
    if (!exempt(row)) unresolved = true;
  }
  const spendLimit = rounds >= limit;
  if (spendLimit && duplicateRun) defer("unnamed landing spend limit");
  return { unresolved, spendLimit, singleProject: projects.size === 1 };
}

type SpendContext = {
  readonly replay: LandArgs;
  readonly ledgerPath: string;
  readonly catalog: string;
  readonly hasForgeRemote: () => boolean;
};
function foreignSpendHold(a: LandArgs, raw: string, ctx: SpendContext): string {
  const spelling = optStr(a, "_repo_spelling") ?? optStr(a, "repo") ?? ".";
  if (suspiciousRepo(repoKey(spelling)) && !ctx.hasForgeRemote())
    defer("unnamed landing spend limit");
  const root = shellQuote(spelling);
  const risk = shellQuote(optStr(a, "risk") ?? "low");
  const ledger = shellQuote(optStr(a, "ledger") ?? ctx.ledgerPath);
  const cat = shellQuote(ctx.catalog);
  const args = `--repo ${root} --repo-name "$CANONICAL_PROJECT" --ref ${shellQuote(raw)}`;
  return `${HOLD}run orch.py land-check ${args} --risk ${risk} --base "$REVIEW_BASE" --head "$REVIEW_HEAD" --ledger ${ledger} --catalog ${cat}`;
}

export function unnamedAdmission(
  a: LandArgs,
  entries: readonly Entry[],
  limit: number,
  current: () => string | undefined,
  ctx: SpendContext,
): string | null {
  const raw = optStr(a, "ref") ?? "";
  const ref = cleanRef(raw);
  if (ref === null || given(a, "plan_ref")) return defer("unnamed landing ref");
  // A numbered forge ref has another cap key than its cleaned label.
  if (capRefKey(ref) !== ref) return forgeAdmission(a, raw, entries);
  const { unresolved, spendLimit, singleProject } = needsProject(entries, ref, limit);
  if (!unresolved) return null;
  if (current() !== undefined) return defer("verified landing project");
  if (spendLimit && !given(ctx.replay, "base") && !given(ctx.replay, "target") && singleProject) {
    return foreignSpendHold(ctx.replay, raw, ctx);
  }
  const retry = orchCommand(
    a,
    "land-check",
    ["--repo", optStr(a, "_repo_spelling") ?? optStr(a, "repo") ?? ".", "--ref", raw],
    ["risk", "base", "head", "plan", "ledger", "catalog", "assets"],
  );
  return HOLD + "name the canonical project and run " + retry + ' --repo-name "$CANONICAL_PROJECT"';
}
