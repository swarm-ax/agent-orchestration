import { lstatSync } from "node:fs";
import { resolve } from "node:path";

import { signal } from "../commands/board/friction-signal.ts";
import { PyFloat, type PyJson } from "../commands/landing/forge/py-json.ts";
import { localStamp } from "../commands/ledger/clock.ts";
import { AppendFailed, ledgerPath, LEDGER_LOCK } from "../commands/ledger/store.ts";
import { skillVersion } from "../commands/ops/usage-store.ts";
import { reviewWriter, type ReviewWrite } from "../commands/review/review-append.ts";
import { ledgerOf, runInputs, type SelectHost } from "./record-state.ts";
import { deferNow, handled, action, type RoutingEnv, type RoutingResult } from "./types.ts";

type RecordCall = {
  call: {
    role: string;
    ref: string;
    complexity: string;
    risk: string;
    cause: string;
    findings: number | undefined;
  };
  repo: string;
  from: string;
  to: string;
  canonicalTo: string;
  pool: string;
  score: unknown;
  runId: string;
  approved?: boolean;
};

function rows(given: RecordCall, now: string, run: string) {
  const { call, repo, from, to, pool, score } = given;
  const { role, ref, complexity, risk, cause, findings } = call;
  // An approved rung may be unrated: its score is null, as Python records it.
  if (score !== null && typeof score !== "number" && !(score instanceof PyFloat))
    deferNow("escalation score");
  const capability =
    typeof score === "number" && !Number.isInteger(score) ? new PyFloat(score) : score;
  const identity = new Map<string, PyJson>([
    ["version", 1],
    ["kind", "local"],
    ["namespace", repo],
    ["local_id", ref],
  ]);
  const receipt = new Map<string, PyJson>([
    ["event", "select-receipt"],
    ["ts", now],
    ["repo", repo],
    ["ref", ref],
    ["run_id", run],
    ["role", role],
    ["complexity", complexity === "" ? null : complexity],
    ["risk", risk === "" ? null : risk],
    ["rubric", null],
    ["rung", to],
    ["service_tier", "default"],
    ["candidates", [to]],
    ["provider_instance", pool],
    [
      "score_breakdown",
      new Map<string, PyJson>([[to, new Map<string, PyJson>([["capability", capability]])]]),
    ],
    ["provisional", false],
  ]);
  if (risk !== "")
    receipt.set("task_shape", new Map<string, PyJson>([["touches_high_risk", risk === "high"]]));
  receipt.set("escalation", true).set("ref_identity", identity);
  const companion = new Map<string, PyJson>([
    ["ts", now],
    ["event", "escalate"],
    ["repo", repo],
    ["role", role],
    ["ref", ref],
    ["from", from],
    ["to", given.canonicalTo],
    ["cause", cause],
  ]);
  if (findings !== undefined) companion.set("findings", findings);
  if (given.approved === true) companion.set("approved", true);
  companion.set("ref_identity", identity);
  return {
    receipt: receipt as unknown as Parameters<ReviewWrite>[0],
    companion: companion as unknown as Parameters<ReviewWrite>[0],
  };
}

/** Both rows share the ledger writer's lock and one append. */
export function recordEscalation(
  given: RecordCall,
  host: SelectHost,
  env: RoutingEnv,
): { follow: string } | { failed: string } {
  const run =
    runInputs({ ...given.call, runId: given.runId }, host).runId ??
    deferNow("escalation needs a run ID");
  const { receipt, companion } = rows(given, localStamp(new Date(host.now.ms)), run);
  // Both the run ID and the local ref have been checked for shell-safe spelling.
  const follow = `; verify with orch.py dispatch-check --selection ${run} --ref ${given.call.ref} --resumed --observed "$DISPATCH_OBSERVATION"; continue and re-review after the change`;
  return appendEscalation(host, env, receipt, companion) ? { follow } : { failed: ledgerOf(host) };
}

/** The cap's best-effort append shares the receipt writer's snapshot and ledger lock. */
export function recordCap(
  host: SelectHost,
  env: RoutingEnv,
  repo: string,
  ref: string,
  role: string,
): boolean {
  const row = signal("escalate", ["cap", "escalate", role], localStamp(new Date(host.now.ms)), {
    repo,
    ref,
    component: "skill:agent-orchestration",
  });
  return appendEscalation(host, env, row);
}

function appendEscalation(
  host: SelectHost,
  env: RoutingEnv,
  row: Parameters<ReviewWrite>[0],
  companion?: Parameters<ReviewWrite>[0],
): boolean {
  const ledger = ledgerOf(host);
  const file = host.journal.readFile(resolve(env.cwd, env.assetsPath));
  const active = lstatSync(ledger, { throwIfNoEntry: false });
  if (file.kind !== "file" || active?.isFile() !== true || active.size === 0)
    deferNow("escalation ledger or assets need Python");
  if (env.env.TZ !== process.env.TZ) deferNow("the time zone needs Python");
  const writer = reviewWriter(
    ledger,
    { map: host.assets, text: file.bytes.toString("utf8") },
    { env: env.env, skillVersion: skillVersion() },
  );
  writer.check();
  if (!host.journal.verify()) deferNow("escalation inputs changed");
  const lock = ledgerPath(ledger, true) + LEDGER_LOCK;
  const lockBefore = lstatSync(lock, { throwIfNoEntry: false });
  const state = { began: false };
  try {
    const held = writer(
      row,
      () => (host.journal.verify() ? undefined : "escalation inputs changed"),
      () => {
        state.began = true;
      },
      companion,
    );
    if (held !== undefined) deferNow(held);
  } catch (error) {
    // Initializing a permanent lock can change the host even when admission fails.
    const lockAfter = lstatSync(lock, { throwIfNoEntry: false });
    if (
      state.began ||
      error instanceof AppendFailed ||
      lockAfter?.mtimeMs !== lockBefore?.mtimeMs ||
      lockAfter?.ino !== lockBefore?.ino
    )
      return false;
    return deferNow(error instanceof Error ? error.message : "escalation write needs Python");
  }
  return true;
}

export function writeError(ledger: string): RoutingResult {
  return handled(1, [
    `error: cannot record escalation in ${ledger}`,
    action(`restore write access to the ledger and its lock at ${ledger} and rerun escalate`),
  ]);
}
