import { shellQuote } from "../commands-dispatch/pycompat.ts";
import { commandRef } from "../commands/landing/command.ts";
import { pyTruthy } from "../commands/landing/forge/py-value.ts";
import { parsePme } from "../commands/review/ledger-fields.ts";
import { runKey } from "../commands/shared/run-id.ts";
import { pyRepr } from "../core/entry.ts";
import { text, type Flags } from "./argv.ts";
import type { HandbackRow } from "./handback-attribution.ts";
import type { ReportRequest } from "./handback-report.ts";
import { deferNow } from "./types.ts";

const RUN_ID_EXPECTED =
  "a turn ID of 1\u2013200 characters matching [A-Za-z0-9._:/-]+ after up to four percent decodes (%XX)";
const EFFECTIVE_EXPECTED = "provider:model@effort with a recognized effort";

export function validationErrors(request: ReportRequest): {
  errors: string[];
  invalidEffective: boolean;
} {
  const errors: string[] = [];
  const badRun = request.flags.has("--run-id") && runKey(request.runId) === undefined;
  if (badRun)
    errors.push(`error: invalid --run-id ${pyRepr(request.runId)}; expected ${RUN_ID_EXPECTED}`);
  const effective = request.effective ?? "";
  const invalidEffective = request.flags.has("--effective") && parsePme(effective) === undefined;
  if (invalidEffective)
    errors.push(
      `error: invalid --effective ${pyRepr(request.effective ?? "")}; expected ${EFFECTIVE_EXPECTED}`,
    );
  return { errors, invalidEffective };
}

function command(
  name: string,
  flags: Flags,
  fields: Record<string, string>,
  preserved: string[],
): string {
  const parts = ["orch.py", name];
  for (const [flag, value] of Object.entries(fields)) parts.push(`--${flag}`, value);
  for (const flag of preserved) if (flags.has(flag)) parts.push(flag, text(flags, flag));
  return parts.map(shellQuote).join(" ");
}

function escalation(
  request: ReportRequest,
  repo: string,
  ref: string,
  effective: string,
  receipt: HandbackRow,
): string {
  const shown = (name: string): string => {
    const value = receipt[name];
    if (!pyTruthy(value)) return `<${name}>`;
    if (typeof value !== "string") return deferNow("handback escalation field needs Python");
    return value;
  };
  const flags = request.flags;
  return command(
    "escalate",
    flags,
    {
      role: "implementer",
      ref,
      current: effective,
      cause: "status",
      "repo-name": repo,
      complexity: shown("complexity"),
      risk: shown("risk"),
      available: text(flags, "--candidates") || "<provider:model,...>",
    },
    ["--assets", "--catalog", "--ledger", "--now"],
  );
}

export function logCommand(
  request: Pick<ReportRequest, "flags" | "ref" | "designBlock">,
  repo: string,
  ref: string,
  run: string,
  effective: string,
): string {
  const { flags, ref: raw, designBlock } = request;
  const shownRef = commandRef({ ref: raw }, ref);
  return command(
    "log",
    flags,
    {
      event: "complete",
      role: "implementer",
      outcome: designBlock ? "blocked-design" : "incomplete",
      ref: shownRef || "<item-ref>",
      "run-id": run || "<run-id>",
      effective: effective || "<provider:model@effort>",
      repo: repo || "<repo>",
    },
    ["--assets", "--catalog", "--ledger", "--repo-dir", "--now"],
  );
}

export const blockerAt = (request: ReportRequest, line: number): string =>
  `${pyRepr(request.report)}:${line}`;

export const completionRetry = (path: string, log: string): string =>
  `action: restore ledger access at ${pyRepr(path)} and rerun ${log}`;

export function completionActions(
  request: ReportRequest,
  done: { effective: string; receipt: HandbackRow },
  { repo, ref, limit }: { repo: string; ref: string; limit: number },
  count: number,
  blocker: number | "receipt" | undefined,
): string[] {
  const { effective, receipt } = done;
  if (blocker !== undefined)
    return [
      `advisory: run ${escalation(request, repo, ref, effective, receipt)} if escalation is needed`,
      `action: read the blocker in ${blocker === "receipt" ? "the receipt summary" : blockerAt(request, blocker)}; then decide and continue, or run the escalation command above`,
    ];
  if (limit > 0 && count >= limit)
    return [`action: ${escalation(request, repo, ref, effective, receipt)}`];
  const progress = limit > 1 ? ` (${count} of ${limit})` : "";
  return [
    `action: continue${progress} on ${effective} for ${ref}; submit the next report with its distinct --run-id`,
  ];
}
