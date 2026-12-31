import { pyTruthy } from "../commands/landing/forge/py-value.ts";
import { safeRef } from "../commands/ledger/attempt.ts";
import { logStamp, unlocatedNow, type LedgerMutationEnv } from "../commands/ledger/common.ts";
import { logAttempt } from "../commands/ledger/log-attempt.ts";
import { text } from "./argv.ts";
import { checkoutRoot } from "./checkout.ts";
import { receiptRun, type HandbackSnapshot, type HandbackRow } from "./handback-attribution.ts";
import type { HandbackLookup } from "./handback-lookup.ts";
import type { ReportRequest } from "./handback-report.ts";
import { deferNow, guarded, type LedgerEnv, type LedgerCommandResult } from "./types.ts";

type Completion = { run: string; receipt: HandbackRow };

export function prepareCompletion(
  env: LedgerEnv,
  request: ReportRequest,
  lookup: HandbackLookup,
  completion: Completion,
  snapshot: HandbackSnapshot,
  effective: string,
  retry: (path: string) => string,
): { projected: readonly HandbackRow[]; record: () => LedgerCommandResult } {
  const { repo, ref, ledger } = lookup;
  const { run, receipt } = completion;
  const vars = env.env ?? deferNow("the caller's environment is unknown");
  const skillVersion = env.skillVersion ?? deferNow("handback skill version is unknown");
  if (!safeRef(ref) || request.ref !== ref) deferNow("handback completion ref needs Python");
  const outcome = request.designBlock ? "blocked-design" : "incomplete";
  const flags = new Map(request.flags)
    .set("--repo", repo)
    .set("--run-id", run)
    .set("--outcome", outcome);
  for (const name of ["complexity", "risk"])
    if (typeof receipt[name] === "string") flags.set(`--${name}`, receipt[name]);
  const input: LedgerMutationEnv = { ...env, env: vars, skillVersion };
  const where = { cwd: checkoutRoot(env) ?? env.cwd, env: vars };
  const projected: HandbackRow = {
    ts: logStamp(flags, input),
    event: "complete",
    repo,
    ref,
    role: "implementer",
    run_id: run,
    effective,
    outcome,
  };
  const latest = snapshot.rows.findLast(
    (row) =>
      row.event === "complete" &&
      row.repo === repo &&
      row.ref === ref &&
      row.role === "implementer" &&
      row.run_id === run,
  );
  const duplicate = latest?.outcome === outcome;
  const useReceipt = receiptRun(receipt) === run && pyTruthy(receipt.provider);
  const values = new Map<string, unknown>(Object.entries(receipt));
  for (const name of ["complexity", "risk", "provider", "model", "effort"])
    if (!pyTruthy(receipt[name])) values.delete(name);
  const identity = receipt.ref_identity;
  if (identity instanceof Map) values.set("ref_identity", Object.fromEntries(identity));
  const selected = useReceipt ? { row: values, line: "" } : undefined;
  if (selected !== undefined && selected.row.has("rubric"))
    deferNow("bound handback rubric needs Python");
  const shownLedger = text(flags, "--ledger") || ledger;
  return {
    projected:
      duplicate || unlocatedNow(flags, vars) ? snapshot.rows : [...snapshot.rows, projected],
    record: () =>
      guarded(() =>
        logAttempt(flags, input, { root: where, input: where }, "complete", ref, undefined, {
          selected,
          retry: retry(shownLedger),
          rungs: {
            effective,
            requested: undefined,
            mismatch: false,
            warning: undefined,
            refusal: undefined,
          },
          check: () => {
            snapshot.check();
            return duplicate;
          },
        }),
      ),
  };
}
