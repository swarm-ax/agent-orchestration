// Read the same ledger snapshot as the landing gate. Keep the first position of a corrected run.
import { preference } from "../../core/assets.ts";
import * as rev from "../review/entry.ts";
import { entryRole, ledgerRefKey, parsePme } from "../review/ledger-fields.ts";
import * as ld from "./entry.ts";
import { reviewDiscovery } from "./review-linked-gate.ts";

type Row = rev.Row;
type Selection = { row: Row; rung: string };
type Total = { run: string; ref: string; count: number };
type Policy = {
  ledgerPath: string;
  lp: ld.LandingPolicy;
  assets: Parameters<typeof preference>[0];
};
const value = (x: unknown) => (typeof x === "string" && x !== "" ? x : undefined);
const hints = {
  CURRENT_RUNG: "provider:model@effort for the implementer",
  TASK_COMPLEXITY: "task complexity",
  TASK_RISK: "task risk",
  AVAILABLE_MODELS: "current provider:model discovery",
};
function escalation(
  a: ld.LandArgs,
  repo: string,
  ledger: string,
  total: Total,
  selection?: Selection,
) {
  const { ref, run, count } = total;
  const selected = selection?.row ?? {};
  const args = ["--role", "implementer", "--ref", ref];
  args.push("--current", selection?.rung ?? "$CURRENT_RUNG");
  args.push("--cause", "findings", "--findings", String(count));
  args.push("--complexity", value(selected.complexity) ?? "$TASK_COMPLEXITY");
  args.push("--risk", value(selected.risk) ?? value(a.risk) ?? "$TASK_RISK");
  args.push("--available", value(reviewDiscovery(a)?.join(",")) ?? "$AVAILABLE_MODELS");
  args.push("--repo-name", repo, "--ledger", ledger);
  let cmd = ld.orchCommand(a, "escalate", args, ["assets", "catalog"]);
  for (const [name, hint] of Object.entries(hints))
    cmd = cmd.replaceAll("'$" + name + "'", '"$' + "{" + name + ":?set " + hint + '}"');
  return run + " for " + ref + "; run: " + cmd;
}
function remember(map: Map<string, Selection>, row: Row) {
  const { provider, model, effort } = row;
  let rung = value(row.effective) ?? value(row.requested);
  if (
    rung === undefined &&
    typeof provider === "string" &&
    typeof model === "string" &&
    typeof effort === "string"
  )
    rung = provider + ":" + model + "@" + effort;
  if (typeof rung !== "string") return;
  const parts = parsePme(rung);
  if (!parts) return;
  map.set(parts[1], { row, rung });
  if (typeof model === "string") map.set(model, { row, rung });
}
function history(entries: readonly rev.Entry[], p: ld.LandingPolicy, key: string) {
  const rounds = new Map<string | number, { pos: number; row: Row }>();
  const selections = new Map<string, Selection>();
  const notes = new Set<string>();
  let last = -1,
    decision: Row = {};
  for (const [pos, raw] of entries) {
    if (
      ld.aliasRepo(raw.get("repo"), p.aliases) !== p.repo ||
      rev.capRefKey(raw.get("ref")) !== key
    )
      continue;
    const row = rev.reviewRow(raw, { allowFloat: true });
    const { event, run_id: run, note } = row;
    if (event === "review-round") {
      const id = typeof run === "string" && rev.runKey(run) !== undefined ? run : pos;
      rounds.set(id, { pos: rounds.get(id)?.pos ?? pos, row });
    } else if (event === "review-cap") decision = row;
    else if (
      event === "friction" &&
      typeof run === "string" &&
      typeof note === "string" &&
      note.startsWith("redesign: ") &&
      note.slice(10).trim()
    )
      notes.add(run);
    else if (entryRole(row) === "implementer") {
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
function reviewActions(a: ld.LandArgs, policy: Policy, entries: readonly rev.Entry[]) {
  const { lp: p, ledgerPath: ledger } = policy;
  const key = rev.capRefKey(ledgerRefKey(p.ref));
  const repo = p.repo;
  if (repo === null || key === undefined) return [];
  const h = history(entries, p, key);
  const { rounds, decision } = h;
  const options = p.options as unknown as rev.ReviewOptions;
  const rows = Array.from(rounds.values(), (x) => x.row);
  const numbers = rev.numberedRounds(rows, options);
  const count = numbers.at(-1) ?? 0;
  const actions: string[] = [];
  const latest = rows.at(-1) ?? {};
  const outcome =
    value(rounds.get(rev.runKey(decision.worker_run) ?? "")?.row.cap_decision) ??
    value(decision.decision);
  if (count > options.max_rounds)
    actions.push(
      key + ": " + String(count) + " review rounds exceed cap " + String(options.max_rounds),
    );
  if (outcome !== undefined || count >= options.max_rounds) {
    if (
      outcome !== "land" &&
      (outcome !== undefined ||
        !["clean", "nonblocking"].includes(rev.reviewOutcome(latest, count, options)))
    ) {
      const root = ld.optStr(a, "repo");
      const args = ["--cap", "--ref", value(latest.ref) ?? key, "--repo-name", repo];
      if (root !== undefined) args.push("--repo-dir", root);
      args.push("--ledger", ledger);
      const cmd = ld.orchCommand(a, "review-round", args, ["assets", "catalog", "ledger"]);
      actions.push(key + ": review cap " + (outcome ?? "decision needed") + "; run " + cmd);
    }
    return actions;
  }
  return ordinaryActions(a, policy, repo, h, numbers);
}
function ordinaryActions(
  a: ld.LandArgs,
  policy: Policy,
  repo: string,
  h: ReturnType<typeof history>,
  numbers: number[],
) {
  const options = policy.lp.options as unknown as rev.ReviewOptions;
  const { rounds, selections, notes, last } = h;
  const { ledgerPath: ledger, assets } = policy;
  const actions: string[] = [];
  const totals = new Map<string, Total>();
  let i = 0;
  for (const [run, { pos, row }] of rounds) {
    const number = numbers[i++] ?? 0;
    if (typeof run !== "string") continue;
    const ref = String(row.ref);
    if (
      rev.reviewOutcome(row, number, options) === "redesign" &&
      !notes.has(rev.runKey(run) ?? "")
    ) {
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
  const limit = preference(assets, "escalation.findings");
  const threshold = typeof limit === "number" && Number.isInteger(limit) && limit >= 1 ? limit : 3;
  for (const [impl, total] of totals)
    if (total.count >= threshold)
      actions.push(escalation(a, repo, ledger, total, selections.get(impl)));
  return actions;
}
export function protocolReminder(
  a: ld.LandArgs,
  policy: Policy,
  entries: readonly rev.Entry[],
): () => string[] {
  const lines = reviewActions(a, policy, entries);
  return () =>
    a.full === true || lines.length <= 10
      ? lines
      : [...lines.slice(0, 10), "… " + String(lines.length - 10) + " more (rerun with --full)"];
}
