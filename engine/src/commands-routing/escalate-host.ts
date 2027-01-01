import { text, type Flags } from "./argv.ts";
import { approvedStep, canonicalRung, effortStep } from "./escalate-approved.ts";
import { capAnswer, escalationReviewHold } from "./escalate-cap.ts";
import {
  escalationCapOptions,
  escalationInputs,
  escalationRef,
  labelledItem,
  requireProvenClaim,
  requireTypedLabel,
} from "./escalate-environment.ts";
import { escalationFindings, escalationHistory } from "./escalate-history.ts";
import {
  escalationRoute,
  givenPaths,
  ignoredRoleFlags,
  invalidOffers,
  inputs,
  repositoryName,
} from "./escalate-inputs.ts";
import { cooledView, coolingNotes, escalationPolicy } from "./escalate-policy.ts";
import { recordEscalation } from "./escalate-record.ts";
import { heldItem } from "./select-holds.ts";
import {
  action,
  deferNow,
  finish,
  guarded,
  handled,
  type RoutingEnv,
  type RoutingResult,
} from "./types.ts";

const IDENTITY_HOLD = "hold review; inspect identity";

const withNotes = (notes: readonly string[], result: RoutingResult): RoutingResult =>
  result.kind === "defer" || notes.length === 0
    ? result
    : {
        kind: "handled",
        exitCode: result.exitCode,
        stdout: notes.join("\n") + "\n" + result.stdout,
        stderr: result.stderr,
      };

export function runHostedEscalation(
  flags: Flags,
  caller: RoutingEnv,
  argv: readonly string[],
): RoutingResult {
  const { pairs, loaded, env } = escalationInputs(flags, caller);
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
  const named = repositoryName(flags, env, argv);
  const held = heldItem({ ...call, ref: call.read, repo: named }, loaded, env);
  requireProvenClaim(held);
  const { repo } = held;
  if (repo === "") deferNow("escalation repository");
  const policy = escalationPolicy(loaded.assets, call.role);
  const host = { ...loaded, view: cooledView(loaded, pairs, env) };
  const cooling = coolingNotes(host, pairs);
  const full = flags.has("--full");
  const ref = escalationRef(flags, env, repo, call.ref, held.item.number !== undefined, argv);
  const typed =
    ref?.changed === true ? { ...held, item: { ...held.item, identity: ref.identity } } : held;
  requireTypedLabel(host, typed, call);
  const at = { ...typed, item: labelledItem(typed.item, call.ref) };
  const ledger = text(flags, "--ledger") || host.ledger;
  const paths = givenPaths(flags);
  const review = escalationReviewHold(host, env, typed, call, ledger, paths);
  // Python admits the item's identity for every role, before it reads the approved target.
  if (review.hold?.startsWith(IDENTITY_HOLD) === true)
    return settle(handled(3, [action(review.hold)]), cooling);
  const approved = call.approved
    ? approvedStep(host, call, route, pairs, (answer) => settle(answer, cooling))
    : undefined;
  const early = [...cooling, ...review.advisories];
  if (review.hold !== undefined && call.role !== "orchestrator")
    return settle(handled(3, [action(review.hold)]), early);
  const notes = [...early, ...ignoredRoleFlags(flags, call.role)];
  // A rung search that ends the call still owes the history's advisory.
  let owed: string[] = [];
  const answer = guarded(() => {
    const resolved = {
      ...call,
      findings: escalationFindings(host, at, route.model.get("id"), call),
    };
    const past = escalationHistory(host, resolved, at, policy.threshold, route, pairs);
    if ("answer" in past) return settle(past.answer, []);
    if (past.done >= policy.cap)
      return withNotes(
        past.lines,
        capAnswer(host, env, at, call, policy.cap, review, escalationCapOptions(flags, env)),
      );
    owed = past.lines;
    const { to, score, pool, cross = "" } = approved ?? effortStep(host, call, route, pairs, env);
    owed = [];
    const suffix = call.approved ? "; approved" : "";
    const line = `escalate: ${call.role} ${route.label} -> ${to.label} (cause ${call.cause}; escalation ${past.done + 1} of ${policy.cap}${suffix})`;
    const act = `${cross}switch the ${call.role} in place to ${to.label} (references/harnesses.md, Switch model in place)`;
    const lead = [...past.lines, line];
    if (flags.has("--dry-run")) {
      const follow = action(act + " and continue; re-review after the change");
      settle(handled(0, [...lead, "note: dry run: nothing logged", follow]), []);
    }
    const advisory = ref?.advisory ?? [];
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
        identity: ref?.identity ?? at.item.identity,
        paths,
        review,
        ...(call.approved ? { approved: true } : {}),
      },
      host,
      env,
    );
    if ("refused" in recorded)
      return withNotes([...past.lines, ...advisory], recorded.refused(ledger));
    const detail = full ? [`logged escalate (${repo}) -> ${ledger}`] : [];
    return handled(0, [...past.lines, ...advisory, line, ...detail, action(act + recorded.follow)]);
  });
  return withNotes([...notes, ...owed], answer);
}
