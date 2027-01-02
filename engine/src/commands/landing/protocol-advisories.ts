// Read the same ledger snapshot as the landing gate. Keep the first position of a corrected run.
import { isWholeDecimal, preference } from "../../core/assets.ts";
import * as rev from "../review/entry.ts";
import { entryRole, ledgerRefKey, parsePme } from "../review/ledger-fields.ts";
import { Defer } from "../review/report-text.ts";
import * as ld from "./entry.ts";
import { reviewDiscovery } from "./review-linked-gate.ts";

type Entries = readonly rev.Entry[];
type Args = ld.LandArgs;
type Row = rev.Row;
type Selection = { row: Row; rung: string };
type Total = { run: string; ref: string; count: number };
type Policy = import("./compositor.ts").CompositorPolicy & { lp: ld.LandingPolicy };
const value = (x: unknown) => (typeof x === "string" && x !== "" ? x : undefined);
const hints = {
  CURRENT_RUNG: "provider:model@effort for the implementer",
  TASK_COMPLEXITY: "task complexity",
  TASK_RISK: "task risk",
  AVAILABLE_MODELS: "current provider:model discovery",
};
function escalation(a: Args, repo: string, ledger: string, total: Total, pick?: Selection) {
  const { ref, run, count } = total;
  const selected = pick?.row ?? {};
  const args = ["--role", "implementer", "--ref", ref];
  args.push("--current", pick?.rung ?? "$CURRENT_RUNG");
  args.push("--cause", "findings", "--findings", String(count));
  args.push("--complexity", value(selected.complexity) ?? "$TASK_COMPLEXITY");
  args.push("--risk", value(selected.risk) ?? value(a.risk) ?? "$TASK_RISK");
  const discovery = reviewDiscovery({
    review_discovery: a.review_discovery,
    available: a.available,
  });
  args.push("--available", value(discovery?.join(",")) ?? "$AVAILABLE_MODELS");
  args.push("--repo-name", repo, "--ledger", ledger);
  let cmd = ld.orchCommand(a, "escalate", args, ["assets", "catalog"]);
  for (const [name, hint] of Object.entries(hints))
    cmd = cmd.replaceAll("'$" + name + "'", '"$' + "{" + name + ":?set " + hint + '}"');
  return run + " for " + ref + "; run: " + cmd;
}
function selectionRung(row: Row): string | undefined {
  const { provider, model, effort } = row;
  const rung = value(row.effective) ?? value(row.requested);
  return (
    rung ??
    (typeof provider === "string" && typeof model === "string" && typeof effort === "string"
      ? `${provider}:${model}@${effort}`
      : undefined)
  );
}

export function protocolSelectionCheck(p: ld.LandingPolicy): (row: Row) => void {
  const key = rev.capRefKey(ledgerRefKey(p.ref));
  return (row) => {
    if (
      key !== undefined &&
      value(p.repo) !== undefined &&
      row.event === "select" &&
      entryRole(row) === "implementer" &&
      ld.aliasRepo(row.repo, p.aliases) === p.repo &&
      rev.capRefKey(row.ref) === key
    )
      parsePme(selectionRung(row));
  };
}

function remember(map: Map<string, Selection>, row: Row) {
  const rung = selectionRung(row);
  if (rung === undefined) return;
  const parts = parsePme(rung);
  if (!parts) return;
  map.set(parts[1], { row, rung });
  if (typeof row.model === "string") map.set(row.model, { row, rung });
}
function history(entries: Entries, p: ld.LandingPolicy, key: string) {
  const rounds = new Map<string | number, { pos: number; row: Row }>();
  const selections = new Map<string, Selection>();
  const notes = new Set<string>();
  let last = -1,
    decision: Row = {};
  for (const [pos, raw] of entries) {
    if (ld.aliasRepo(raw.get("repo"), p.aliases) !== p.repo) continue;
    if (rev.capRefKey(raw.get("ref")) !== key) continue;
    const row = rev.reviewRow(raw, { allowFloat: true });
    const { event, run_id: run, note } = row;
    if (event === "review-round") {
      const id = typeof run === "string" && rev.runKey(run) !== undefined ? run : pos;
      rounds.set(id, { pos: rounds.get(id)?.pos ?? pos, row });
    } else if (event === "review-cap") decision = row;
    else if (event === "friction" && typeof run === "string" && typeof note === "string") {
      if (note.startsWith("redesign: ") && note.slice(10).trim()) notes.add(run);
    } else if (entryRole(row) === "implementer") {
      if (event === "select") remember(selections, row);
      if (event === "escalate") last = pos;
    }
  }
  return { rounds, selections, notes, last, decision };
}
function blocking(row: Row) {
  const counts = row.finding_classes;
  if (!rev.isMap(counts)) return 0;
  let n = 0;
  for (const k of rev.REVIEW_BLOCKING_CLASSES) {
    const v = counts[k];
    if (typeof v === "number" && Number.isInteger(v) && v > 0) n += v;
  }
  return n;
}
function reviewActions(a: Args, policy: Policy, entries: Entries) {
  const { lp: p } = policy;
  const ledger = value(a.ledger) ?? policy.ledgerPath;
  const key = rev.capRefKey(ledgerRefKey(p.ref));
  const repo = value(p.repo);
  if (repo === undefined || key === undefined) return [];
  const h = history(entries, p, key);
  const { rounds, decision } = h;
  const options = p.options as unknown as rev.ReviewOptions;
  const rows = Array.from(rounds.values(), (x) => x.row);
  const numbers = rev.numberedRounds(rows, { ...options });
  const count = numbers.at(-1) ?? 0;
  const actions: string[] = [];
  const latest = rows.at(-1) ?? {};
  const outcome =
    value(rounds.get(rev.runKey(decision.worker_run) ?? "")?.row.cap_decision) ??
    value(decision.decision);
  if (count > options.max_rounds)
    actions.push(`${key}: ${count} review rounds exceed cap ${options.max_rounds}`);
  if (outcome !== undefined || count >= options.max_rounds) {
    if (
      outcome !== "land" &&
      (outcome !== undefined ||
        !["clean", "nonblocking"].includes(rev.reviewOutcome(latest, count, options)))
    ) {
      const root = value(a.repo);
      const args = ["--cap", "--ref", value(latest.ref) ?? key, "--repo-name", repo];
      if (root !== undefined) args.push("--repo-dir", root);
      args.push("--ledger", ledger);
      const cmd = ld.orchCommand(a, "review-round", args, ["assets", "catalog", "ledger"]);
      actions.push(key + ": review cap " + (outcome ?? "decision needed") + "; run " + cmd);
    }
    return actions;
  }
  return ordinaryActions(a, policy, ledger, repo, h, numbers);
}
type History = ReturnType<typeof history>;
function ordinaryActions(
  a: Args,
  policy: Policy,
  ledger: string,
  repo: string,
  h: History,
  numbers: number[],
) {
  const options = policy.lp.options as unknown as rev.ReviewOptions;
  const { rounds, selections, notes, last } = h;
  const { assets } = policy;
  const actions: string[] = [];
  const totals = new Map<string, Total>();
  let i = 0;
  for (const [run, { pos, row }] of Array.from(rounds)) {
    const number = numbers[i++] ?? 0;
    if (typeof run !== "string") continue;
    const ref = String(row.ref);
    const redesign = rev.reviewOutcome(row, number, options) === "redesign";
    if (redesign && !notes.has(rev.runKey(run) ?? "")) {
      const args = ["--event", "friction", "--ref", ref, "--run-id", run];
      args.push("--repo", repo, "--ledger", ledger);
      const cmd = ld.orchCommand(a, "log", args, ["assets"]);
      const suffix =
        " --note 'redesign: '\"$" + '{REDESIGN_REF_OR_SCOPE_CUT:?set the issue ref or scope cut}"';
      actions.push("redesign " + run + ": record the issue ref or scope cut; run: " + cmd + suffix);
    }
    const impl = row.implementer;
    const n = blocking(row);
    if (pos > last && typeof impl === "string" && impl && n)
      totals.set(impl, { run, ref, count: (totals.get(impl)?.count ?? 0) + n });
  }
  const escalationPrefs = preference(assets, "escalation");
  const limit: unknown =
    escalationPrefs instanceof Map && !isWholeDecimal(escalationPrefs, "findings")
      ? escalationPrefs.get("findings")
      : undefined;
  const threshold = typeof limit === "number" && Number.isInteger(limit) && limit >= 1 ? limit : 3;
  for (const [impl, total] of Array.from(totals))
    if (total.count >= threshold)
      actions.push(escalation(a, repo, ledger, total, selections.get(impl)));
  return actions;
}
export function protocolReminder(a: Args, policy: Policy, entries: Entries): () => string[] {
  return () => {
    let lines: string[];
    try {
      lines = reviewActions(a, policy, entries);
    } catch (error) {
      // Preflight validates the snapshot. A reporting failure cannot restart a decided landing.
      if (error instanceof Defer)
        throw new Error("protocol reminder inputs changed", { cause: error });
      throw error;
    }
    return a.full === true || lines.length <= 10
      ? lines
      : [...lines.slice(0, 10), "… " + String(lines.length - 10) + " more (rerun with --full)"];
  };
}
