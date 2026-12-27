// The retry and status commands a landing prints, and the manual queue route (`_landing_retry`,
// `_fresh_receipt`, `_status_command`, `manual_queue`, `_forge_queue_check`, `_manual_queue_check`),
// with the texts `queue_status` prints for an answer, held until no step can defer.
import { shellQuote } from "../../../commands-dispatch/pycompat.ts";
import { pythonRegex } from "../../../parity/regex.ts";
import { shown as cut } from "../../../supervision/text.ts";
import { truthy } from "../../review/projection.ts";
import { Defer, pySplit } from "../../review/report-text.ts";
import { given, landCheckCommand, oneCall } from "../command.ts";
import type { LandArgs } from "../command.ts";
import { parseForgeItem } from "../forge-item.ts";
import { LandingRetry, QueueOutcomeUnknown } from "./errors.ts";
import { forgeMessage } from "./forge-text.ts";

// queue_status holds its lines with the same helper (#1646 F1).
export { heldOutput } from "./forge-text.ts";
import { isDict, isList } from "./py-json.ts";
import type { PyJson } from "./py-json.ts";

const DIGITS = pythonRegex(String.raw`\A[0-9]+\Z`);
const NO_LAND = "add - Land: <command> to the target policy before admission";
const STATUS_QUERY =
  "query($owner:String!, $name:String!, $number:Int!) { repository(owner:$owner, name:$name) { " +
  "pullRequest(number:$number) { headRefOid mergeQueueEntry { id } merged mergeCommit { oid } } } }";

/** Where printed lines go. */
export type Out = (line: string) => void;

/** The range a queue check names. */
export type QueueRange = { readonly head: string; readonly base_ref: string };

/** `str(a.name)`: text, or `None` for None; a missing value (an AttributeError) or one argparse
 * never sets is Python's to decide. */
function shown(a: LandArgs, name: string): string {
  const value = a[name];
  if (value === null) return "None";
  if (typeof value !== "string") throw new Defer(`a ${name} that is not text`);
  return value;
}

/** `_fresh_receipt`: rewrite the receipt. */
export const freshReceipt = (a: LandArgs): string =>
  landCheckCommand(
    a,
    ["--write-receipt", shown(a, "receipt")],
    ["operation", "receipt", "base", "head"],
  );

/** `_status_command`. */
export const statusCommand = (a: LandArgs): string =>
  landCheckCommand(a, ["--status"], ["operation", "base", "head", "write_receipt"]);

/** `_landing_retry`: the command that retries after `error`, or null when none does. */
export function landingRetry(a: LandArgs, error: Error): string | null {
  if (error.message.includes("changed before"))
    return given(a, "receipt") ? freshReceipt(a) : landCheckCommand(a, [], ["head", "base"]);
  if (error instanceof LandingRetry || (oneCall(a) && error instanceof QueueOutcomeUnknown))
    return given(a, "_landing_retry_command")
      ? shown(a, "_landing_retry_command")
      : landCheckCommand(a);
  return null;
}

/** `manual_queue`: prints how to route a queue admission by hand; `land` is the policy's `Land`. */
export function manualQueue(ref: string, head: string, land: unknown, out: Out): void {
  const process = truthy(land) ? land : NO_LAND;
  // Python prints the first line, then raises an AttributeError.
  if (typeof process !== "string") throw new Defer("a policy Land that is not text");
  const item = parseForgeItem(ref);
  out(`enqueue: use the repository Land process for ${ref} at ${head}`);
  out("Land: " + pySplit(process).join(" "));
  const parts = item?.repo.split("/") ?? [];
  if (
    item === undefined ||
    parts[0] !== "github.com" ||
    parts.length !== 3 ||
    !DIGITS.test(item.itemId)
  ) {
    out("status: check the item timeline for admission, removal or merge");
    return;
  }
  const [host = "", owner = "", name = ""] = parts;
  const argv = ["gh", "api", "--hostname", host, "graphql", "-f", "query=" + STATUS_QUERY];
  argv.push("-f", "owner=" + owner, "-f", "name=" + name, "-F", "number=" + item.itemId);
  out("status: " + argv.map(shellQuote).join(" "));
}

/** `_forge_queue_check`. */
export const forgeQueueCheck = (a: LandArgs, range: QueueRange): string =>
  `check ${shown(a, "target")} at ${range.head} on ${range.base_ref} in the forge's merge queue`;

/** `_manual_queue_check`: how to confirm the queue by hand, and for an executable the replies. */
export function manualQueueCheck(a: LandArgs, range: QueueRange): string {
  const check = forgeQueueCheck(a, range);
  if (a["adapter"] === "github")
    return `${check} and verify the PR's merge queue or merge state on GitHub`;
  const [pending, retry] = ["pending", "not-admitted"].map((outcome) =>
    landCheckCommand(
      a,
      ["--queue-confirmation", outcome, "--head", range.head, "--operation", "merge"],
      ["base", "head", "operation"],
    ),
  );
  return `${check}; if pending, run ${pending}; if absent after resolving any removal reason, run ${retry}`;
}

/** `_land_check_command(a, "--write-receipt", a.receipt, omit=("receipt", "head", "base"))`. */
export const rewriteCommand = (a: LandArgs): string =>
  landCheckCommand(a, ["--write-receipt", shown(a, "receipt")], ["receipt", "head", "base"]);

/** `_land_check_command(a, "--operation", "merge", omit=("head", "base"))`. */
export const mergeCommand = (a: LandArgs): string =>
  landCheckCommand(a, ["--operation", "merge"], ["head", "base"]);

/** `shlex.join(("git", "-C", root, "fetch", "--all"))`. */
export const fetchAll = (root: string): string =>
  ["git", "-C", root, "fetch", "--all"].map(shellQuote).join(" ");

/** The `not admitted` reason: the forge's text, or GitHub's truthy `pending_checks` on `head`. */
export function notAdmittedReason(
  reason: PyJson | undefined,
  head: string,
  pending?: PyJson,
): string {
  const text = typeof reason === "string" ? forgeMessage(reason) : "";
  if (pending === undefined) return text;
  // `", ".join(pending)`: a list's items, a str's characters or a dict's keys, each a str.
  const names: readonly PyJson[] = isList(pending)
    ? pending
    : typeof pending === "string"
      ? Array.from(pending).map((s): PyJson => s)
      : isDict(pending)
        ? [...pending.keys()].map((s): PyJson => s)
        : [null];
  const texts: string[] = [];
  for (const name of names) {
    if (typeof name !== "string") throw new Defer("Python fails joining these pending checks");
    texts.push(name);
  }
  return `required checks pending on ${head} (${texts.join(", ")})`;
}

/** `"removed: " + core._shown(" ".join(reason.split()), 200)`. */
export const removedLine = (reason: string): string =>
  "removed: " + cut(pySplit(reason).join(" "), 200);
