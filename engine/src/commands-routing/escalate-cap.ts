import { join } from "node:path";

import { budgetOptions, ON_CAP } from "../commands-dispatch/verdict-holds.ts";
import { orchCommand } from "../commands/landing/command.ts";
import { pyRepr } from "../core/entry.ts";
import { requireResolvedCorrections } from "./escalate-item.ts";
import { recordCap } from "./escalate-record.ts";
import type { Escalation } from "./escalate-step.ts";
import { selectHold, type HeldItem } from "./select-holds.ts";
import type { SelectHost } from "./select-host.ts";
import { action, deferNow, handled, type RoutingEnv, type RoutingResult } from "./types.ts";

/** Review cap rows with legacy local labels name the same item as their stamped counterparts. */
export function escalationReviewHold(
  host: SelectHost,
  env: RoutingEnv,
  at: HeldItem,
  call: Escalation,
): string | undefined {
  requireResolvedCorrections(host.rows);
  const legacy = (row: (typeof host.rows)[number]) =>
    row.repo === at.repo && row.ref === call.ref && row.ref_identity === undefined
      ? { ...row, ref_identity: at.item.identity }
      : row;
  const hold = selectHold(
    { ...call, adjudicated: true },
    { ...host, rows: host.rows.map(legacy), unranked: host.unranked.map(legacy) },
    env,
    at,
  );
  if (hold.advisories.length) deferNow("escalation review hold");
  return hold.hold;
}

export function capAnswer(
  host: SelectHost,
  env: RoutingEnv,
  at: HeldItem,
  call: Escalation,
  cap: number,
  reviewHold: string | undefined,
  dry: boolean,
): RoutingResult {
  const { repo } = at;
  const { ref, role } = call;
  const { on_cap: policy } = budgetOptions(
    host.assets,
    { ...env, repoRoot: at.root },
    true,
    (name) => {
      const file = host.journal.readFile(join(at.root, name));
      if (file.kind === "dangling") return deferNow("dangling policy");
      return file.kind === "file" ? file.bytes : undefined;
    },
  );
  if (!ON_CAP.has(policy)) return deferNow("escalation review hold");
  const command = orchCommand({}, "log", ["--event", "friction", "--repo", repo, "--ref", ref], []);
  const exhausted =
    policy === "ask"
      ? "report it to the user with the evidence"
      : `close or park the PR, keep the base behavior, and file a redesign issue with the round evidence, then run ${command} --note "redesign: $REDESIGN_REF"`;
  const lines: string[] = [];
  if (dry && !host.journal.verify()) deferNow("escalation inputs changed");
  if (!dry && !recordCap(host, env, repo, ref, role))
    lines.push(
      `note: could not record friction signal; restore write access to ${pyRepr(host.ledger)}`,
    );
  return handled(3, [
    ...lines,
    `escalation cap reached (${cap} of ${cap}) for ${ref}`,
    action(reviewHold ?? exhausted),
  ]);
}
