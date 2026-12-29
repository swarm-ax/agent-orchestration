import { text, type Flags } from "./argv.ts";
import { approvedStep, canonicalRung, currentRoute, effortStep } from "./escalate-approved.ts";
import { capAnswer, escalationReviewHold } from "./escalate-cap.ts";
import { escalationFindings, escalationHistory } from "./escalate-history.ts";
import {
  escalationRoute,
  hostedOffers,
  ignoredRoleFlags,
  invalidOffers,
  inputs,
} from "./escalate-inputs.ts";
import {
  cooledView,
  coolingNotes,
  escalationPolicy,
  loadEscalationHost,
} from "./escalate-policy.ts";
import { recordEscalation, writeError } from "./escalate-record.ts";
import { heldItem } from "./select-holds.ts";
import { selectJournal, watchSelectCheckouts } from "./select-journal.ts";
import {
  action,
  deferNow,
  finish,
  guarded,
  handled,
  type RoutingEnv,
  type RoutingResult,
} from "./types.ts";

const withNotes = (notes: readonly string[], result: RoutingResult): RoutingResult =>
  result.kind === "defer" || notes.length === 0
    ? result
    : {
        kind: "handled",
        exitCode: result.exitCode,
        stdout: notes.join("\n") + "\n" + result.stdout,
        stderr: result.stderr,
      };

export function runHostedEscalation(flags: Flags, env: RoutingEnv): RoutingResult {
  if (env.repoRoot !== env.cwd) deferNow("escalation ref or checkout");
  const journal = selectJournal();
  const checkout = watchSelectCheckouts(journal.journal, [env.repoRoot], env);
  if (checkout !== undefined) deferNow(checkout);
  const pairs = hostedOffers(flags);
  const loaded = loadEscalationHost(env, journal, text(flags, "--role"));
  if (loaded.pendingDefer !== undefined) deferNow(loaded.pendingDefer);
  const settle = (answer: RoutingResult, lines: readonly string[]): never => {
    if (!loaded.journal.verify()) deferNow("escalation inputs changed");
    return finish(withNotes(lines, answer));
  };
  // Python stops before the command when no offer is left.
  if (pairs.length === 0) deferNow("escalation offers need Python");
  const invalid = invalidOffers(pairs);
  if (invalid !== undefined) return settle(invalid, []);
  const checked = escalationRoute(flags, pairs, loaded.catalog, loaded.resolve);
  if (checked.refusal !== undefined) return settle(checked.refusal, []);
  const route = checked.route;
  const call = inputs(flags, route.rung);
  const at = heldItem(call, loaded, env);
  const { repo } = at;
  if (repo === "") deferNow("escalation repository");
  const policy = escalationPolicy(loaded.assets, call.role);
  const host = { ...loaded, view: cooledView(loaded, pairs, env) };
  const cooling = coolingNotes(host, pairs);
  const hold = escalationReviewHold(host, env, at, call);
  const approved = call.approved
    ? approvedStep(host, call, route, pairs, (answer) => settle(answer, cooling))
    : undefined;
  if (hold !== undefined && call.role !== "orchestrator")
    return settle(handled(3, [action(hold)]), cooling);
  const notes = [...cooling, ...ignoredRoleFlags(flags, call.role)];
  return withNotes(
    notes,
    guarded(() => {
      const resolved = {
        ...call,
        findings: escalationFindings(host, at, route.model.get("id"), call),
      };
      const past = escalationHistory(host, resolved, at, policy.threshold, route, pairs);
      if ("answer" in past) return settle(past.answer, []);
      if (past.done >= policy.cap)
        return withNotes(
          past.lines,
          capAnswer(host, env, at, call, policy.cap, hold, flags.has("--dry-run")),
        );
      const {
        to,
        score,
        pool,
        cross = "",
      } = approved ?? effortStep(host, call, currentRoute(host, call, pairs), pairs, env);
      const suffix = call.approved ? "; approved" : "";
      const line = `escalate: ${call.role} ${route.label} -> ${to.label} (cause ${call.cause}; escalation ${past.done + 1} of ${policy.cap}${suffix})`;
      const act = `${cross}switch the ${call.role} in place to ${to.label} (references/harnesses.md, Switch model in place)`;
      const lead = [...past.lines, line];
      if (flags.has("--dry-run")) {
        const follow = action(act + " and continue; re-review after the change");
        settle(handled(0, [...lead, "note: dry run: nothing logged", follow]), []);
      }
      const recorded = recordEscalation(
        {
          call: resolved,
          repo,
          from: canonicalRung(host, `${route.pair}@${call.current.effort}`),
          to: to.rung,
          canonicalTo: canonicalRung(host, to.rung),
          pool,
          score,
          runId: flags.has("--run-id") ? text(flags, "--run-id") : "auto",
          ...(call.approved ? { approved: true } : {}),
        },
        host,
        env,
      );
      if ("failed" in recorded) return withNotes(past.lines, writeError(recorded.failed));
      return handled(0, [...lead, action(act + recorded.follow)]);
    }),
  );
}
