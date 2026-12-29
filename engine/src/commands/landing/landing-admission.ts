import { cleanRef } from "../../projection/clean-ref.ts";
import type { Entry } from "../review/ledger-read.ts";
import { defer } from "../review/node-round-helpers.ts";
import { capRefKey } from "../review/review-rows.ts";
import { reviewRow } from "../review/row-types.ts";
import { given, optStr, orchCommand, type LandArgs } from "./command.ts";
import { parseForgeItem } from "./forge-item.ts";
import { HOLD } from "./stop.ts";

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
  if (findings !== undefined && findings !== null && !Array.isArray(findings))
    return defer("landing findings format");
  // Python blocks only on `blocking is True`; other truthy values are not modelled.
  const flag = row["blocking"] ?? false;
  if (typeof flag !== "boolean") return defer("landing blocking format");
  return (
    row["event"] === "implementation" &&
    !given(row, "blocking") &&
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

function needsProject(entries: readonly Entry[], ref: string, limit: number): boolean {
  let unresolved = false;
  let rounds = 0;
  for (const [, raw] of entries) {
    const event = raw.get("event");
    if (
      event === "usage" ||
      event === "gate" ||
      event === "quota-sample" ||
      raw.get("component") === "skill:agent-orchestration"
    )
      continue;
    if (event === "identity-correction") defer("landing identity correction");
    const key = raw.get("ref");
    if (key === undefined || key === null) continue;
    if (typeof key !== "string") return defer("landing ref format");
    if (capRefKey(key) !== capRefKey(ref)) continue;
    if (key !== ref) defer("unnamed landing ref spelling");
    const row = reviewRow(raw, { allowFloat: true });
    checkLocal(row, ref);
    // Commit presence, tree equivalence and lineage can establish a project via H4.
    if (
      (event === "implementation" || event === "review-round") &&
      (given(row, "base") || given(row, "head"))
    )
      defer("unnamed landing range evidence");
    // An upper bound is sufficient. Python resolves duplicate slots and patch adjacency.
    if (event === "review-round" && ++rounds >= limit) defer("unnamed landing spend limit");
    if (!exempt(row)) unresolved = true;
  }
  return unresolved;
}

export function unnamedAdmission(
  a: LandArgs,
  entries: readonly Entry[],
  limit: number,
  current: () => string | undefined,
): string | null {
  const raw = optStr(a, "ref") ?? "";
  const ref = cleanRef(raw);
  if (ref === null || given(a, "plan_ref")) return defer("unnamed landing ref");
  // A numbered forge ref has another cap key than its cleaned label. Only a read-only plan is
  // modelled for it: `needsProject` and the plan's identity reads still defer on related rows.
  if (capRefKey(ref) !== ref && !(given(a, "plan") && parseForgeItem(raw) !== undefined))
    return defer("unnamed landing ref");
  if (!needsProject(entries, ref, limit)) return null;
  if (current() !== undefined) return defer("verified landing project");
  const retry = orchCommand(
    a,
    "land-check",
    ["--repo", optStr(a, "_repo_spelling") ?? optStr(a, "repo") ?? ".", "--ref", raw],
    ["risk", "base", "head", "plan", "ledger", "catalog", "assets"],
  );
  return HOLD + "name the canonical project and run " + retry + ' --repo-name "$CANONICAL_PROJECT"';
}
