import { join } from "node:path";

import { budgetOptions, ON_CAP } from "../commands-dispatch/verdict-holds.ts";
import { orchCommand } from "../commands/landing/command.ts";
import { pyRepr } from "../core/entry.ts";
import type { Review } from "./escalate-marks.ts";
import { recordCap } from "./escalate-record.ts";
import type { Escalation } from "./escalate-step.ts";
import type { HeldItem } from "./select-holds.ts";
import type { SelectHost } from "./select-host.ts";
import { action, deferNow, handled, type RoutingEnv, type RoutingResult } from "./types.ts";

export { escalationReviewHold } from "./escalate-marks.ts";

export function capAnswer(
  host: SelectHost,
  env: RoutingEnv,
  at: HeldItem,
  { ref, printed, role }: Escalation,
  cap: number,
  review: Review,
  options: {
    assets: string | true | undefined;
    ledger: string | true | undefined;
    dry: boolean;
    replay: boolean;
  },
): RoutingResult {
  const { repo } = at;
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
  const command = orchCommand(
    { ref: printed, assets: options.assets, ledger: options.ledger },
    "log",
    ["--event", "friction", "--repo", repo, "--ref", review.recorded ?? ref],
    ["assets", "ledger"],
  );
  const exhausted =
    policy === "ask"
      ? "report it to the user with the evidence"
      : `close or park the PR, keep the base behavior, and file a redesign issue with the round evidence, then run ${command} --note "redesign: $REDESIGN_REF"`;
  const lines: string[] = [];
  const { dry, replay, ledger } = options;
  if ((dry || replay) && !host.journal.verify()) deferNow("escalation inputs changed");
  if (replay && !dry)
    lines.push(
      "note: ledger write skipped with --now and no explicit ledger location; to record it, rerun with --ledger <ledger.jsonl>",
    );
  if (!dry && !replay && !recordCap(host, env, { repo, ref, role, review }))
    lines.push(
      `note: could not record friction signal; restore write access to ${pyRepr(typeof ledger === "string" && ledger !== "" ? ledger : host.ledger)}`,
    );
  return handled(3, [
    ...lines,
    `escalation cap reached (${cap} of ${cap}) for ${ref}`,
    action(review.hold ?? exhausted),
  ]);
}
