import { safeRef } from "../commands/ledger/attempt.ts";
import { text, type Flags } from "./argv.ts";
import { escalationHistory } from "./escalate-history.ts";
import {
  cooledView,
  coolingNotes,
  escalationPolicy,
  loadEscalationHost,
} from "./escalate-policy.ts";
import { recordEscalation, writeError } from "./escalate-record.ts";
import {
  approvedStep,
  currentRoute,
  effortStep,
  type Escalation,
  type EscalationHost,
} from "./escalate-step.ts";
import { badPairs, offeredPairs, parseRung, requireInlineText } from "./inputs.ts";
import { heldItem, selectHold } from "./select-holds.ts";
import { selectJournal, watchSelectCheckouts } from "./select-journal.ts";
import { action, deferNow, handled, type RoutingEnv, type RoutingResult } from "./types.ts";

function parseApprovedTarget(flags: Flags) {
  const approved = flags.has("--approved");
  const toRaw = text(flags, "--to");
  if (approved !== (toRaw !== "")) deferNow("--approved and --to go together");
  const to = approved ? parseRung(toRaw) : undefined;
  if (approved && to === undefined) deferNow("approved target needs Python");
  return { approved, to };
}

function inputs(flags: Flags, env: RoutingEnv): Escalation {
  const role = text(flags, "--role");
  const ref = text(flags, "--ref");
  const cause = text(flags, "--cause");
  const complexity = text(flags, "--complexity");
  const risk = text(flags, "--risk");
  const coordination = text(flags, "--coordination");
  const implementer = requireInlineText(text(flags, "--implementer"));
  const rawFindings = text(flags, "--findings");
  const findings = rawFindings === "" ? undefined : Number(rawFindings);
  const current = parseRung(text(flags, "--current"));
  const { approved, to } = parseApprovedTarget(flags);
  if (!current || !safeRef(ref) || env.repoRoot !== env.cwd) deferNow("escalation ref or checkout");
  if (
    (role === "orchestrator" && (coordination === "" || complexity !== "" || risk !== "")) ||
    (role !== "orchestrator" && (complexity === "" || risk === "" || coordination !== "")) ||
    (role === "reviewer" ? implementer === "" : implementer !== "") ||
    (cause === "findings" && findings === undefined) ||
    (findings !== undefined && !Number.isSafeInteger(findings))
  )
    deferNow("escalation role inputs need Python");
  return {
    role,
    ref,
    cause,
    complexity,
    risk,
    coordination,
    implementer,
    findings,
    current,
    approved,
    to,
  };
}

const withNotes = (notes: readonly string[], result: RoutingResult): RoutingResult =>
  result.kind === "defer" || notes.length === 0
    ? result
    : handled(result.exitCode, [...notes, ...result.stdout.trimEnd().split("\n")]);

/** Only the same offered model's next rated effort, after the shared host and hold checks. */
export function runHostedEscalation(flags: Flags, env: RoutingEnv): RoutingResult {
  const call = inputs(flags, env);
  const journal = selectJournal();
  const checkout = watchSelectCheckouts(journal.journal, [env.repoRoot], env);
  if (checkout !== undefined) deferNow(checkout);
  const pairs = offeredPairs(requireInlineText(text(flags, "--available")));
  if (badPairs(pairs).length) deferNow("escalation offers need Python");
  const loaded = loadEscalationHost(env, journal);
  const at = heldItem(call, loaded, env);
  if (loaded.pendingDefer !== undefined) deferNow(loaded.pendingDefer);
  const { repo } = at;
  if (repo === "") deferNow("escalation repository");
  const policy = escalationPolicy(loaded.assets, call.role);
  const host = { ...loaded, view: cooledView(loaded, pairs) };
  const approved = call.approved === true ? approvedStep(host, call, pairs) : undefined;
  const route = currentRoute(host, call, pairs);
  const notes = coolingNotes(host, pairs);
  // Legacy rows of this local item have no identity field. The cap reads them by repo and ref.
  const legacy = (row: EscalationHost["rows"][number]) =>
    row.repo === repo && row.ref === call.ref && row.ref_identity === undefined
      ? { ...row, ref_identity: at.item.identity }
      : row;
  const hold = selectHold(
    call,
    { ...host, rows: host.rows.map(legacy), unranked: host.unranked.map(legacy) },
    env,
    at,
  );
  // The review cap stops a worker; an orchestrator only hits its own escalation cap.
  if (hold.advisories.length || (hold.hold !== undefined && call.role === "orchestrator"))
    deferNow("escalation review hold");
  const past =
    hold.hold === undefined
      ? escalationHistory(host, call, at, policy, route, pairs)
      : { answer: handled(3, [action(hold.hold)]) };
  if ("answer" in past) {
    if (!host.journal.verify()) deferNow("escalation inputs changed");
    return withNotes(notes, past.answer);
  }
  const { here, to, score, pool } = approved ?? effortStep(host, call, route);
  const suffix = call.approved === true ? "; approved" : "";
  const line = `escalate: ${call.role} ${here.label} -> ${to.label} (cause ${call.cause}; escalation ${past.done + 1} of ${policy.cap}${suffix})`;
  const act = `switch the ${call.role} in place to ${to.label} (references/harnesses.md, Switch model in place)`;
  const lead = [...notes, ...past.lines, line];
  if (flags.has("--dry-run")) {
    if (!host.journal.verify()) deferNow("escalation inputs changed");
    return handled(0, [
      ...lead,
      "note: dry run: nothing logged",
      action(act + " and continue; re-review after the change"),
    ]);
  }
  const recorded = recordEscalation(
    {
      call,
      repo,
      from: here.rung,
      to: to.rung,
      pool,
      score,
      runId: flags.has("--run-id") ? text(flags, "--run-id") : "auto",
      ...(call.approved === true ? { approved: true } : {}),
    },
    host,
    env,
  );
  if ("failed" in recorded)
    return withNotes([...notes, ...past.lines], writeError(recorded.failed));
  return handled(0, [...lead, action(act + recorded.follow)]);
}
