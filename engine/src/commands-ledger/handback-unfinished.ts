import { shellQuote } from "../commands-dispatch/pycompat.ts";
import { commandRef } from "../commands/landing/command.ts";
import { parsePme } from "../commands/review/ledger-fields.ts";
import { runKey } from "../commands/shared/run-id.ts";
import { pyRepr } from "../core/entry.ts";
import { activeReceipt, rung, scopedRows } from "./handback-attribution.ts";
import { blockedCatalog } from "./handback-catalog.ts";
import { handbackLookup } from "./handback-lookup.ts";
import type { ReportRequest } from "./handback-report.ts";
import { deferNow, handled, type LedgerCommandResult, type LedgerEnv } from "./types.ts";

const RUN_ID_EXPECTED =
  "a turn ID of 1\u2013200 characters matching [A-Za-z0-9._:/-]+ after up to four percent decodes (%XX)";
const EFFECTIVE_EXPECTED = "provider:model@effort with a recognized effort";

export function validationErrors(request: ReportRequest): {
  errors: string[];
  invalidEffective: boolean;
} {
  const errors: string[] = [];
  const badRun = request.runId !== "" && runKey(request.runId) === undefined;
  if (badRun)
    errors.push(`error: invalid --run-id ${pyRepr(request.runId)}; expected ${RUN_ID_EXPECTED}`);
  const effective = request.effective ?? "";
  const invalidEffective = effective !== "" && parsePme(effective) === undefined;
  if (invalidEffective)
    errors.push(
      `error: invalid --effective ${pyRepr(request.effective ?? "")}; expected ${EFFECTIVE_EXPECTED}`,
    );
  return { errors, invalidEffective };
}

function attribution(
  request: ReportRequest,
  lookup: ReturnType<typeof handbackLookup>,
  invalidEffective: boolean,
) {
  const { flags, ref: raw } = request;
  const { alias, repo, ref, ledger, hours, now } = lookup;
  const rawRun = flags.get("--run-id");
  const givenRun = runKey(rawRun);
  const rows = scopedRows(ledger, ref, raw.trim(), repo, alias);
  const receipt = activeReceipt(rows, rawRun, now, hours);
  const run = givenRun ?? (rawRun === undefined ? (receipt?.run ?? "") : "");
  const effective = flags.has("--effective")
    ? invalidEffective
      ? ""
      : (request.effective ?? "")
    : rung(receipt?.row ?? {});
  return { run, effective };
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
  const command = [
    "orch.py",
    "log",
    "--event",
    "complete",
    "--role",
    "implementer",
    "--outcome",
    designBlock ? "blocked-design" : "incomplete",
    "--ref",
    shownRef || "<item-ref>",
    "--run-id",
    run || "<run-id>",
    "--effective",
    effective || "<provider:model@effort>",
    "--repo",
    repo || "<repo>",
  ];
  for (const flag of ["--assets", "--catalog", "--ledger", "--repo-dir", "--now"]) {
    const value = flags.get(flag);
    if (typeof value === "string") command.push(flag, value);
  }
  return command.map(shellQuote).join(" ");
}

function missingDesign(request: ReportRequest, fields: Record<string, string>): string[] {
  return request.designBlock
    ? Object.entries(fields)
        .filter(([, value]) => value === "")
        .map(([name]) => (name === "run" ? "--run-id" : `--${name}`))
    : [];
}

export function routeUnfinished(
  env: LedgerEnv,
  request: ReportRequest,
  status: string,
  line: number,
  header: string[],
  validation: { invalid: boolean; invalidEffective: boolean },
): LedgerCommandResult {
  const { ref: raw } = request;
  const lookup = handbackLookup(env, request);
  const { repo, ref, limit, auto } = lookup;
  const blocked = status === "blocked";
  const canCount = !blocked || blockedCatalog(env, request.catalog, header);
  const { run, effective } = attribution(request, lookup, validation.invalidEffective);
  const missing = missingDesign(request, { repo, ref, run, effective });
  if (missing.length > 0)
    return handled(1, [
      ...header,
      `action: supply ${missing.join(", ")} and run ${request.rerunDesign()}`,
    ]);
  if (auto && [repo, ref, run, effective].every((value) => value !== ""))
    deferNow("handback completion needs Python");
  if (limit && effective && canCount) deferNow("handback observation needs Python");
  const why = auto
    ? "complete the missing or ambiguous receipt fields"
    : "preferences.handback.auto_classify is false; record this handback manually";
  header.push(`advisory: ${raw}: ${why}`);
  if (blocked) header.push(`advisory: blocker at ${pyRepr(request.report)}:${line}`);
  return handled(validation.invalid ? 1 : 0, [
    ...header,
    `action: ${logCommand(request, repo, ref, run, effective)}`,
  ]);
}
