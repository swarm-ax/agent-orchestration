import { rowToPyObject } from "../commands-dispatch/dispatch-ledger.ts";
import { orchCommand } from "../commands/landing/command.ts";
import { PyFloat, type PyJson } from "../commands/landing/forge/py-json.ts";
import { localStamp } from "../commands/ledger/clock.ts";
import type { ReviewWrite } from "../commands/review/review-append.ts";
import { text, type Flags } from "./argv.ts";
import { marked } from "./escalate-marks.ts";
import type { SelectHold } from "./select-holds.ts";
import type { SelectHost } from "./select-host.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

export const escalationStamp = ({ now }: SelectHost, env: RoutingEnv): string =>
  env.clock?.stamp ?? localStamp(new Date(now.ms));

export type RecordCall = {
  call: {
    role: string;
    ref: string;
    printed: string;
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
  identity: Record<string, unknown>;
  flags: Flags;
  review: SelectHold;
  approved?: boolean;
};

export function escalationRows(
  given: RecordCall,
  now: string,
  run: string,
): { receipt: Parameters<ReviewWrite>[0]; companion: Parameters<ReviewWrite>[0] } {
  const { call, repo, from, to, pool, score } = given;
  const { role, ref, complexity, risk, cause, findings } = call;
  // An approved rung may be unrated: its score is null, as Python records it.
  if (score !== null && typeof score !== "number" && !(score instanceof PyFloat))
    deferNow("escalation score");
  const capability =
    typeof score === "number" && !Number.isInteger(score) ? new PyFloat(score) : score;
  const identity = rowToPyObject(given.identity);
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
  if (ref.startsWith("#")) receipt.set("exact_shorthand", true);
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
    receipt: marked(receipt as unknown as Parameters<ReviewWrite>[0], given.review),
    companion: marked(companion as unknown as Parameters<ReviewWrite>[0], given.review),
  };
}

/** The verification command carries the same explicit paths as the escalation. */
export function escalationFollow(given: RecordCall, run: string): string {
  const selection = run.startsWith("-") ? [`--selection=${run}`] : ["--selection", run];
  const preserve = ["assets", "catalog", "ledger"];
  const givenPaths = Object.fromEntries(
    preserve
      .filter((name) => given.flags.has(`--${name}`))
      .map((name) => [name, text(given.flags, `--${name}`)]),
  );
  const command = orchCommand(
    givenPaths,
    "dispatch-check",
    [...selection, "--ref", given.call.printed, "--resumed"],
    preserve,
  );
  return `; verify with ${command} --observed "$DISPATCH_OBSERVATION"; continue and re-review after the change`;
}
