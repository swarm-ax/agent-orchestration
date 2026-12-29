import { safeRef } from "../commands/ledger/attempt.ts";
import { text, type Flags } from "./argv.ts";
import { approvedStep, currentRoute, effortStep, unpaired } from "./escalate-approved.ts";
import { escalationHistory } from "./escalate-history.ts";
import {
  cooledView,
  coolingNotes,
  escalationPolicy,
  loadEscalationHost,
} from "./escalate-policy.ts";
import { recordEscalation, writeError } from "./escalate-record.ts";
import { badPairs, offeredPairs, parseRung, requireInlineText } from "./inputs.ts";
import { heldItem, selectHold } from "./select-holds.ts";
import { selectJournal, watchSelectCheckouts } from "./select-journal.ts";
import { action, deferNow, finish, handled, type RoutingEnv, type RoutingResult } from "./types.ts";

function inputs(flags: Flags, env: RoutingEnv) {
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
  const approved = flags.has("--approved");
  const toRaw = text(flags, "--to");
  const to = parseRung(toRaw);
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
    toRaw,
    to,
  };
}

const withNotes = (notes: readonly string[], result: RoutingResult): RoutingResult =>
  result.kind === "defer" || notes.length === 0
    ? result
    : handled(result.exitCode, [...notes, ...result.stdout.trimEnd().split("\n")]);

/** The approved rung, the same model's next rated effort, or the one other offer that steps up. */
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
  const route = currentRoute(host, call, pairs);
  const settle = (answer: RoutingResult, lines: readonly string[]): never => {
    if (!host.journal.verify()) deferNow("escalation inputs changed");
    return finish(withNotes(lines, answer));
  };
  const lone = unpaired(call.approved, call.toRaw, host.resolve);
  if (lone !== undefined) return settle(lone, []);
  const notes = coolingNotes(host, pairs);
  // Legacy rows of this local item have no identity field. The cap reads them by repo and ref.
  const legacy = (row: (typeof host.rows)[number]) =>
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
  // Python refuses an approved target before it reads the review cap or the history.
  const approved = call.approved
    ? approvedStep(host, call, route, pairs, (answer) => settle(answer, notes))
    : undefined;
  const past =
    hold.hold === undefined
      ? escalationHistory(host, call, at, policy, route, pairs)
      : { answer: handled(3, [action(hold.hold)]) };
  if ("answer" in past) return settle(past.answer, notes);
  const { to, score, pool, cross = "" } = approved ?? effortStep(host, call, route, pairs);
  const suffix = call.approved ? "; approved" : "";
  const line = `escalate: ${call.role} ${route.label} -> ${to.label} (cause ${call.cause}; escalation ${past.done + 1} of ${policy.cap}${suffix})`;
  const act = `${cross}switch the ${call.role} in place to ${to.label} (references/harnesses.md, Switch model in place)`;
  const lead = [...notes, ...past.lines, line];
  if (flags.has("--dry-run")) {
    const follow = action(act + " and continue; re-review after the change");
    settle(handled(0, [...lead, "note: dry run: nothing logged", follow]), []);
  }
  const recorded = recordEscalation(
    {
      call,
      repo,
      from: `${route.pair}@${call.current.effort}`,
      to: to.rung,
      pool,
      score,
      runId: flags.has("--run-id") ? text(flags, "--run-id") : "auto",
      ...(call.approved ? { approved: true } : {}),
    },
    host,
    env,
  );
  if ("failed" in recorded)
    return withNotes([...notes, ...past.lines], writeError(recorded.failed));
  return handled(0, [...lead, action(act + recorded.follow)]);
}
