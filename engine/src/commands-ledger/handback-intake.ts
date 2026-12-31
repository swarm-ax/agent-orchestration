import { prepareReceipt } from "../receipt.ts";
import { validationErrors } from "./handback-actions.ts";
import { receiptBinding } from "./handback-binding.ts";
import { handbackRef, receiptIdentity } from "./handback-checkout.ts";
import { logStamp, preference, prepareIntakeContext, prepareSeal } from "./handback-intake-ctx.ts";
import { type Pair, archiveOnly, commitReceipt, pairedCompletion } from "./handback-intake-io.ts";
import type { ReportRequest } from "./handback-report.ts";
import { sidecar } from "./handback-text.ts";
import { routeUnfinished } from "./handback-unfinished.ts";
import { deferNow, handled, type LedgerCommandResult, type LedgerEnv } from "./types.ts";

export { pyRepr } from "./handback-intake-ctx.ts";

const REPORT_BYTES = 256 * 1024;
const rejected = new Map([
  ["invalid", "ask the child to correct its orch-receipt fields and rerun handback"],
  [
    "wrong-pr",
    "ask for a receipt for the bound PR, or pass the intended PR URL as --ref if the item binding is wrong, then rerun handback",
  ],
  ["closed-pr", "provide an open pull request for delivery, then rerun handback"],
  [
    "wrong-repo",
    "correct the receipt PR or set --repo to its qualified repository and rerun handback",
  ],
  [
    "head-mismatch",
    "ask the child for a receipt matching the current PR or checkout head, then rerun handback",
  ],
  [
    "unavailable",
    "restore forge access or select the worker checkout with --repo-dir, then rerun handback",
  ],
]);

function nextAction(
  env: LedgerEnv,
  request: ReportRequest,
  firstLine: number,
  receipt: ReturnType<typeof prepareReceipt>,
  stage: Pair["stage"],
): LedgerCommandResult {
  const { check, status, pr } = receipt;
  if (check === "head-mismatch" && pr === null && !request.repoDir)
    return handled(1, ["action: pass the worker checkout with --repo-dir and rerun handback"]);
  const action = rejected.get(check);
  if (action !== undefined) return handled(1, ["action: " + action]);
  if (status === "DONE") {
    const verification =
      check === "no-head" ? "receipt declares no commit to verify" : "head matches " + check;
    return handled(0, [
      "action: review the result (" +
        verification +
        ") and verify self-reported CHECKS before completion",
    ]);
  }
  if (status === "ESCALATE")
    return handled(0, [
      "action: route the escalation using the receipt summary (references/escalation.md)",
    ]);
  if (status !== "BLOCKED" && status !== "INCOMPLETE") deferNow("receipt block is missing");
  return routeUnfinished(
    env,
    request,
    status.toLowerCase(),
    firstLine,
    [],
    { invalid: false, invalidEffective: false },
    stage,
  );
}

export function handbackIntake(
  env: LedgerEnv,
  request: ReportRequest,
  raw: Buffer,
  declared: string,
  firstLine: number,
  expectedRepo: string,
): LedgerCommandResult {
  const { env: vars, skillVersion } = env;
  if (vars === undefined || skillVersion === undefined || vars.TZ !== process.env.TZ)
    deferNow("receipt intake needs environment and skill version");
  if (raw.length > REPORT_BYTES) deferNow("receipt size or flags need Python");
  const { assets, root, repo, ledger } = prepareIntakeContext(
    env,
    vars,
    request.repo ?? "",
    request.repoDir,
  );
  const ref = handbackRef(request.ref, () => ({ cwd: root, env: vars }));
  const directory = ledger + ".receipts";
  const receipt = prepareReceipt(
    {
      mode: "intake",
      raw: raw.toString("base64"),
      ...sidecar(env, request.receipt),
      directory,
      checkout: root,
      ...receiptBinding(request, expectedRepo, ledger, repo, ref),
      ...(declared === "" ? {} : { declared }),
      expectPr: request.expectPr,
      designBlock: request.designBlock,
      budget: preference(assets.assets, "handback.summary_bytes"),
    },
    vars,
  );
  if (receipt.check === "missing") deferNow("receipt block is missing");
  const { errors } = validationErrors(request);
  if (errors.length) {
    archiveOnly(directory, receipt);
    return handled(1, [...errors, "action: correct the handback flags and rerun handback"]);
  }
  const identity = receiptIdentity(request, repo, { cwd: root, env: vars });
  const { target, seal } = prepareSeal(env, vars, skillVersion, assets);
  const ts = logStamp(request.flags, { ...env, env: vars, skillVersion });
  const completion = pairedCompletion(target);
  const action = nextAction(env, request, firstLine, receipt, completion.stage);
  if (action.status === "defer") return action;
  const summary = commitReceipt(
    target,
    vars,
    receipt,
    { ts, repo, ref, run: request.runId || null, identity, seal },
    completion,
  );
  return {
    status: "handled",
    exitCode: action.exitCode,
    stdout: summary + "\n" + action.stdout,
    stderr: action.stderr,
  };
}
