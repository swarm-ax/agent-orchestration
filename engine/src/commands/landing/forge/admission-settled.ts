// F15.21, `orch_landing_once.revalidate_settled`: a cached effect stands only while the forge still
// shows the item and range it recorded; otherwise the replay holds and asks to verify it.
import { Defer } from "../../review/report-text.ts";
import { given, landCheckCommand, optStr } from "../command.ts";
import { parseForgeItem } from "../forge-item.ts";
import type { AdmissionPorts } from "./admission-ports.ts";
import { PyValueError } from "./errors.ts";
import { effectCoordinates } from "./prepare.ts";
import { isDict, type PyJson } from "./py-json.ts";
import { sameItem } from "./py-value.ts";
import { validateAdapter } from "./queue-status.ts";
import { freshReceipt } from "./queue-text.ts";

/** The hold `revalidate_settled` returns in place of a cached effect. */
export interface SettledHold {
  readonly status: 3;
  readonly stdout: string;
  readonly stderr: "";
}

/** The live range, with GitHub's closing references for its head and base branch. */
function liveCoordinates(ports: AdmissionPorts, a: Record<string, unknown>): PyJson {
  const live = ports.forge(a, "read", null);
  if (!isDict(live)) throw new Defer("a live range that is not a dict");
  if (a["adapter"] !== "github") return effectCoordinates(live);
  const [target, head, baseRef] = [live.get("target"), live.get("head"), live.get("base_ref")];
  if (typeof target !== "string" || head === undefined || baseRef === undefined)
    throw new Defer("Python's closing reference read decides this live range");
  const issues = ports.closingIssues(target, head, baseRef);
  return effectCoordinates(new Map(live).set("linked_issues", [...issues]));
}

/** `revalidate_settled(core, a, previous)`: `previous` while the forge shows the recorded item and
 * range, else the hold that asks to verify it. `a.target` and `a.adapter` change as Python's do. */
export function revalidateSettled<T>(
  ports: AdmissionPorts,
  a: Record<string, unknown>,
  previous: T,
): T | SettledHold {
  if (a["json"] === true)
    throw new Defer("orch_json.command_output renders revalidate_settled's JSON hold (B7)");
  if (!("_approved_range" in a)) throw new Defer("Python raises AttributeError without a range");
  const approved = a["_approved_range"] as PyJson;
  let error: string;
  try {
    const target = isDict(approved) ? approved.get("target") : null;
    if (typeof target !== "string" || parseForgeItem(target) === undefined)
      throw new PyValueError("restore the canonical forge target in the recorded operation");
    a["target"] = target;
    const repo = optStr(a, "repo") ?? "";
    a["adapter"] = validateAdapter(ports, a, ports.repoDir(repo === "" ? "." : repo))["adapter"];
    if (sameItem(liveCoordinates(ports, a), approved)) return previous;
    error = "forge range changed since the recorded operation";
  } catch (caught) {
    if (!(caught instanceof PyValueError)) throw caught;
    error = caught.message;
  }
  const retry = given(a, "receipt") ? freshReceipt(a) : landCheckCommand(a, [], ["base", "head"]);
  const stdout = `action: hold landing; ${error}; verify the previous outcome before running ${retry}\n`;
  return { status: 3, stdout, stderr: "" };
}
