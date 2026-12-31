import { resolve } from "node:path";

import type { LogAssets } from "../commands/ledger/log-assets.ts";
import { isAbsent } from "../commands/shared/sandbox.ts";
import type { Flags } from "./argv.ts";
import { validationErrors } from "./handback-actions.ts";
import { delivered, intakeExpectedRepo } from "./handback-delivery.ts";
import { handbackIntake, pyRepr } from "./handback-intake.ts";
import { readReport, reportStatus, reportTexts, userPath } from "./handback-text.ts";
import { routeUnfinished } from "./handback-unfinished.ts";
import { deferNow, handled, type LedgerCommandResult, type LedgerEnv } from "./types.ts";

export { pyRepr, userPath };

export type ReportRequest = {
  ref: string;
  report: string;
  expectPr: boolean;
  designBlock: boolean;
  runId: string;
  effective?: string;
  repo?: string;
  repoDir: string;
  catalog: string;
  receipt: string;
  hasIntakeFlags?: boolean;
  /** `orch.py handback ...` as the corrective command spells it, without `--design-block`. */
  rerun: () => string;
  flags: Flags;
  assets: LogAssets | undefined;
  rerunDesign: () => string;
  ledgerRepo: (root: string) => string | undefined;
};

const list = (values: readonly string[]): string =>
  `[${[...new Set(values)].map((value) => JSON.stringify(value)).join(", ")}]`;

/** Refuses a `--receipt` sidecar that does not exist; a present one is recorded by Python. */
function refuseSidecar(env: LedgerEnv, sidecar: string): LedgerCommandResult {
  if (!isAbsent(resolve(env.cwd, userPath(env, sidecar))))
    deferNow("receipt intake records a ledger row");
  return handled(1, ["action: supply a readable JSON file with --receipt and rerun handback"]);
}

/** `_delivery_action` for non-logging statuses, plus the refused `--design-block`. */
function nextAction(
  request: ReportRequest,
  status: string,
  declared: string,
  prCount: number,
  detected: boolean,
  line: number,
): string {
  const { ref, report } = request;
  if (request.designBlock)
    return `remove --design-block for the ${status} report and run ${request.rerun()}`;
  if (status === "delivery detected") {
    const evidence = prCount
      ? `the ${prCount} detected pull request${prCount === 1 ? "" : "s"}`
      : "the detected head evidence";
    return `verify delivery for ${ref} using ${evidence}`;
  }
  if (declared === "done" && status === "incomplete")
    return `ask the child for its delivery for ${ref}`;
  if (status === "unknown") {
    if (declared === "escalate")
      return `use the implementer's escalation assessment at ${pyRepr(report)}:${line} (references/escalation.md)`;
    return `ask the implementer for a leading DONE, BLOCKED or INCOMPLETE status for ${ref}, then rerun ${request.rerun()}`;
  }
  return `review the ${detected ? "delivery evidence" : "result"} for ${ref}`;
}

function classifyStatus(declared: string, detected: boolean, expectPr: boolean): string {
  if (declared === "escalate") return "unknown";
  if (declared === "done" && expectPr && !detected) return "incomplete";
  if (declared !== "") return declared;
  if (detected) return "delivery detected";
  return expectPr ? "incomplete" : "unknown";
}

function maybeIntake(
  env: LedgerEnv,
  request: ReportRequest,
  raw: Buffer,
  texts: readonly string[],
  declared: string,
  firstLine: number,
): LedgerCommandResult | undefined {
  if (request.receipt === "" && !texts.some((text) => text.includes("orch-receipt")))
    return undefined;
  if (request.hasIntakeFlags === true) deferNow("receipt intake flags need Python");
  if (request.receipt !== "" && isAbsent(resolve(env.cwd, userPath(env, request.receipt))))
    return refuseSidecar(env, request.receipt);
  // Python cannot print a lone surrogate, which only JSON escapes can produce.
  if (texts.some((text) => !text.isWellFormed())) deferNow("lone surrogate needs Python");
  const expected = intakeExpectedRepo(env, request, texts[0] ?? "");
  return handbackIntake(env, request, raw, declared, firstLine, expected);
}

export function handbackReport(env: LedgerEnv, request: ReportRequest): LedgerCommandResult {
  const report = readReport(env, request.report);
  const texts = reportTexts(report.text);
  const [declared, line] = reportStatus(texts);
  const intake = maybeIntake(env, request, report.raw, texts, declared, line);
  if (intake !== undefined) return intake;
  const { urls, shas, final } = delivered(env, request, texts);
  const detected = urls.length > 0 || shas.length > 0;
  const status = classifyStatus(declared, detected, request.expectPr);
  const header = [
    "receipt action: ask the child for its orch-receipt block and rerun handback with the report",
    `handback: ${status} | declared status: ${declared || "missing"} | pull requests: ${list(urls)} | ` +
      `head SHAs: ${list(shas)} | final PR line: ${final === undefined ? "null" : JSON.stringify(final)} | ` +
      "delivery verified: no",
  ];
  return routeReport(env, request, {
    header,
    declared,
    status,
    detected,
    line,
    prCount: new Set(urls).size,
  });
}

type Classified = {
  header: string[];
  declared: string;
  status: string;
  detected: boolean;
  line: number;
  prCount: number;
};

function routeReport(
  env: LedgerEnv,
  request: ReportRequest,
  result: Classified,
): LedgerCommandResult {
  const { header, declared, status, detected, line, prCount } = result;
  if (request.designBlock && status !== "blocked")
    return handled(1, [
      ...header,
      `action: ${nextAction(request, status, declared, prCount, detected, line)}`,
    ]);
  const { errors, invalidEffective } = validationErrors(request);
  if ((status === "incomplete" && declared !== "done") || status === "blocked")
    return routeUnfinished(env, request, status, line, [...header, ...errors], {
      invalid: errors.length > 0,
      invalidEffective,
    });
  const action =
    errors.length > 0
      ? `replace the invalid values and rerun ${request.rerun()}`
      : nextAction(request, status, declared, prCount, detected, line);
  return handled(errors.length > 0 ? 1 : 0, [...header, ...errors, `action: ${action}`]);
}
