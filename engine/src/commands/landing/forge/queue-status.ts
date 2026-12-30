// F12, `orch_landing_queue_receipt.queue_status` (`land-check --status`): the queue receipt's
// status at the forge and the one next step. TS only (D5): a merged receipt also records the PR's
// lineage, after every read that can defer.
import { given, optStr, type LandArgs } from "../command.ts";
import { parseForgeItem, type ForgeItem } from "../forge-item.ts";
import { inside } from "../preflight-args.ts";
import { PyKeyError, PyOSError, PyValueError } from "./errors.ts";
import * as markers from "./markers.ts";
import { isDict, type PyJson, type PyObject } from "./py-json.ts";
import { dictGet, pyEq, pyStr, pyTruthy } from "./py-value.ts";
import type { StatusPorts } from "./queue-ports.ts";
import * as text from "./queue-text.ts";
import { adviceAfterMerge, closeLineage } from "./receipt-closing.ts";

const ALONE =
  "use --status --adapter ADAPTER --target ITEM --ref ITEM --risk LEVEL --receipt FILE alone";
const UNREAD = "make the adapter return pending, merged with sha, or removed with reason";

/** What `queue_status` knows when it stops; the recovery it prints depends on it. */
type Seen = {
  a: LandArgs;
  state: PyObject | null;
  outstanding: boolean;
  marker: PyJson | undefined;
};

const marked = (seen: Seen) => seen.marker === "pending" || seen.marker === "admitted";

/** `_validate_adapter(a, root)`: an executable adapter by its real path, outside the checkout. */
export function validateAdapter(
  ports: Pick<StatusPorts, "files" | "context">,
  a: LandArgs,
  root: string,
): LandArgs {
  if (!given(a, "adapter") || a["adapter"] === "github") return a;
  const { files, context } = ports;
  const adapter = files.realpath(markers.expandUser(String(a["adapter"]), context.env));
  if (inside(files.realpath(root), adapter))
    throw new PyValueError("run a trusted executable adapter outside the candidate checkout");
  return { ...a, adapter };
}

/** The saved queue receipt for `item`, else the `ValueError` that asks for it. */
function queueReceipt(ports: StatusPorts, a: LandArgs, item: ForgeItem): PyObject {
  const path = markers.expandUser(String(a["receipt"]), ports.context.env);
  const saved = markers.readReceipt(ports.files, path);
  const valid = isDict(saved) ? saved : new Map<string, PyJson>();
  const sha = (key: string) => {
    const value = valid.get(key);
    return typeof value === "string" && markers.COMMIT_SHA.test(value);
  };
  const decision = valid.get("decision");
  if (
    !isDict(saved) ||
    !pyEq(saved.get("version"), 1) ||
    saved.get("risk") !== a["risk"] ||
    saved.get("target") !== `${item.repo}#${item.itemId}` ||
    saved.get("repo") !== item.repo ||
    saved.get("queue") !== true ||
    (decision !== "queued" && decision !== "land") ||
    typeof saved.get("base_ref") !== "string" ||
    !sha("head") ||
    !sha("base_tip")
  )
    throw new PyValueError("pass the queue receipt for this item with --receipt FILE");
  return saved;
}

/** A receipt field the receipt check made sure is a str. */
const field = (state: PyObject, key: string): string => {
  const value = state.get(key);
  return typeof value === "string" ? value : "";
};

const queueRange = (state: PyObject) => ({
  head: field(state, "head"),
  base_ref: field(state, "base_ref"),
});

/** F12.6: the `not admitted` line. */
function notAdmitted(seen: Seen, state: PyObject, saved: PyObject, result: PyObject): string {
  const { a } = seen;
  const github = a["adapter"] === "github";
  const pending = result.get("pending_checks");
  const why = text.notAdmittedReason(
    result.get("reason"),
    field(state, "head"),
    github && pyTruthy(pending) ? pending : undefined,
  );
  let next: string;
  const guidance = result.get("checks_guidance");
  if (github && result.get("all_required_checks_skipped") === true) next = pyStr(guidance ?? null);
  else if (github && pyTruthy(result.get("checks_error"))) {
    next = pyTruthy(guidance)
      ? pyStr(guidance)
      : "grant the token read access to check runs and commit statuses, then recheck with " +
        text.statusCommand(a);
  } else if (saved.get("decision") === "queued" || (github && result.get("range_changed") === true))
    next = "run " + text.rewriteCommand(a);
  else if (marked(seen))
    next = `${text.manualQueueCheck(a, queueRange(state))}; recheck with ${text.statusCommand(a)}`;
  else next = "run " + text.mergeCommand(a);
  return `not admitted; ${why || "the adapter reports no queue entry"}; ${next}`;
}

type Answer = {
  readonly item: ForgeItem;
  readonly saved: PyObject;
  readonly state: PyObject;
  readonly root: string;
  readonly advice: ReturnType<StatusPorts["advicePlan"]>;
};

/** F12.3-F12.9: the action for the forge's `result`, or the `ValueError` it is. */
function answer(ports: StatusPorts, seen: Seen, found: Answer, result: PyJson): string {
  const { a } = seen;
  const { item, saved, state, root } = found;
  if (seen.outstanding && markers.reportedQueueStatus(state, result) === null)
    throw new PyValueError("queue outcome unknown for the reviewed range");
  // Python reads GitHub's `checks_error` with `.get`: an AttributeError on anything but a dict.
  const checksError = a["adapter"] === "github" ? dictGet(result, "checks_error") : undefined;
  if (!isDict(result)) throw new PyValueError(UNREAD);
  if (pyTruthy(checksError)) ports.out(`note: GitHub checks unreadable: ${pyStr(checksError)}`);
  const [status, sha, reason] = [result.get("status"), result.get("sha"), result.get("reason")];
  if (status === "merged" && typeof sha === "string" && markers.COMMIT_SHA.test(sha)) {
    closeLineage(ports.closing, item, saved, ports.out);
    const advice = adviceAfterMerge(() =>
      ports.landingAdvice(a, field(state, "head"), found.advice),
    );
    return `merged at ${sha}; ${text.fetchAll(root)}${advice}`;
  }
  if (status === "not admitted") return notAdmitted(seen, state, saved, result);
  if (status === "pending")
    return (seen.outstanding || marked(seen)) && saved.get("decision") === "land"
      ? "pending; record confirmed admission with " + text.mergeCommand(a)
      : "pending; recheck with " + text.statusCommand(a);
  if (status === "removed" && typeof reason === "string" && !markers.pyBlank(reason)) {
    ports.out(text.removedLine(reason));
    return "resolve the removal reason, then run " + text.rewriteCommand(a);
  }
  throw new PyValueError(UNREAD);
}

/** F12.10: the recovery after an error, from what `queue_status` knew. */
function recovery(seen: Seen): string {
  const { a, state } = seen;
  if (seen.outstanding && state !== null) return text.manualQueueCheck(a, queueRange(state));
  if (marked(seen) && state !== null)
    return `${text.manualQueueCheck(a, queueRange(state))}; retry with ${text.statusCommand(a)}`;
  if (a["adapter"] !== "github" && state !== null)
    return text.forgeQueueCheck(a, queueRange(state));
  return `retry with ${text.statusCommand(a)}`;
}

/** F12.2 onwards: the checkout, the receipt, the attempt or marker, then the forge's status. */
function read(ports: StatusPorts, seen: Seen, item: ForgeItem): string {
  const { files, context } = ports;
  const repo = optStr(seen.a, "repo") ?? "";
  const root = ports.repoDir(markers.expandUser(repo === "" ? "." : repo, context.env));
  // Python changes `a.adapter` before the checkout check, so a failing check names the real path.
  seen.a = validateAdapter({ ...ports }, seen.a, root);
  if (!ports.hasForgeRepo(root, item.repo))
    throw new PyValueError(
      "choose a checkout remote whose effective fetch URL matches the canonical forge repository",
    );
  const { a } = seen;
  const saved = queueReceipt(ports, a, item);
  const state = new Map(saved).set("base", saved.get("base_tip") ?? null);
  seen.state = state;
  const receipt = String(a["receipt"]);
  seen.outstanding =
    a["adapter"] !== "github" &&
    files.exists(markers.attemptPath(files, receipt, state, context.env));
  if (a["adapter"] === "github") {
    const path = markers.githubMarkerPath(files, a, state, context);
    seen.marker = markers.readAttemptMarker(files, path)?.get("state");
  }
  // A merged status prints the worktree advice, whose settings are read before the forge's status.
  const advice = ports.advicePlan(a);
  return answer(ports, seen, { item, saved, state, root, advice }, ports.forge(a, state));
}

/** `queue_status(core, a)` (`land-check --status`): prints the `action:` line and returns the rc. */
export const receiptQueueStatus = (ports: StatusPorts, args: LandArgs): number =>
  text.heldOutput(ports.out, (out) => queueStatus({ ...ports, out }, args));

function queueStatus(ports: StatusPorts, args: LandArgs): number {
  const seen: Seen = { a: args, state: null, outstanding: false, marker: undefined };
  let action: string;
  try {
    const item = parseForgeItem(String(args["ref"]));
    const flagged = ["operation", "plan", "clear_followup"].some((name) => given(args, name));
    const target = item === undefined ? undefined : `${item.repo}#${item.itemId}`;
    if (!given(args, "adapter") || item === undefined || args["target"] !== target)
      throw new PyValueError(ALONE);
    if (!given(args, "receipt") || flagged) throw new PyValueError(ALONE);
    action = read(ports, seen, item);
  } catch (error) {
    const handled =
      error instanceof PyValueError || error instanceof PyOSError || error instanceof PyKeyError;
    if (!handled) throw error;
    ports.out(`action: hold landing; ${error.message}; ${recovery(seen)}`);
    return 3;
  }
  ports.out("action: " + action);
  return 0;
}
