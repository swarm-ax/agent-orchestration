// F15.21, `orch_landing_once.revalidate_settled`: a cached effect stands only while the forge still
// shows the item and range it recorded; otherwise the replay holds and asks to verify it.
import { Defer } from "../../review/report-text.ts";
import { given, optStr } from "../command.ts";
import { parseForgeItem } from "../forge-item.ts";
import type { AdmissionPorts } from "./admission-ports.ts";
import { LandingInvariant, PyValueError } from "./errors.ts";
import { effectCoordinates } from "./prepare.ts";
import { isDict, isList, type PyJson } from "./py-json.ts";
import { at, sameItem } from "./py-value.ts";
import { validateAdapter } from "./queue-status.ts";
import { settledOutput } from "./settled-output.ts";

/** The hold `revalidate_settled` returns in place of a cached effect. */
export interface SettledHold {
  readonly status: 1 | 3;
  readonly stdout: string;
  readonly stderr: "";
}

function invalid(error: LandingInvariant): SettledHold {
  return { status: 1, stdout: error.lines().join("\n") + "\n", stderr: "" };
}

/** The live range, with GitHub's closing references for its head and base branch. */
function liveCoordinates(ports: AdmissionPorts, a: Record<string, unknown>): PyJson {
  const live = ports.forge(a, "read", null);
  if (!isDict(live)) throw new LandingInvariant("expected a checked forge range");
  if (a["adapter"] !== "github") return effectCoordinates(live);
  const target = live.get("target");
  if (typeof target !== "string") throw new LandingInvariant("expected a checked forge target");
  if (!live.has("head") || !live.has("base_ref"))
    throw new LandingInvariant("missing live range fields");
  const [head, baseRef] = [at(live, "head"), at(live, "base_ref")];
  const issues = ports.closingIssues(target, head, baseRef);
  return effectCoordinates(new Map(live).set("linked_issues", [...issues]));
}

/** Defers on an int a JS number may have rounded: Python compares the recorded ints exactly. */
function exact(value: PyJson): void {
  if (typeof value === "number" && !Number.isSafeInteger(value))
    throw new Defer("a recorded range with an integer past 2**53");
  if (isList(value)) for (const item of value) exact(item);
  if (isDict(value)) for (const item of value.values()) exact(item);
}

/** `revalidate_settled(core, a, previous)`: `previous` while the forge shows the recorded item and
 * range, else the hold that asks to verify it. `a.target`, `a.adapter` and what the forge call
 * writes change as Python's do, on a copy that replaces `a` unless a Defer ends the call. */
export function revalidateSettled<T>(
  ports: AdmissionPorts,
  a: Record<string, unknown>,
  previous: T,
): T | SettledHold {
  if (!("_approved_range" in a)) return invalid(new LandingInvariant("missing approved range"));
  const approved = a["_approved_range"] as PyJson;
  exact(approved);
  if (given(a, "receipt") && typeof a["receipt"] !== "string")
    return invalid(new LandingInvariant("expected --receipt to be text"));
  const next: Record<string, unknown> = { ...a };
  let error: string;
  try {
    const target = isDict(approved) ? approved.get("target") : null;
    if (typeof target !== "string" || parseForgeItem(target) === undefined)
      throw new PyValueError("restore the canonical forge target in the recorded operation");
    next["target"] = target;
    const repo = optStr(next, "repo") ?? "";
    const root = ports.repoDir(repo === "" ? "." : repo);
    next["adapter"] = validateAdapter(ports, next, root)["adapter"];
    if (sameItem(liveCoordinates(ports, next), approved)) {
      Object.assign(a, next);
      return previous;
    }
    error = "forge range changed since the recorded operation";
  } catch (caught) {
    if (caught instanceof LandingInvariant) return invalid(caught);
    if (!(caught instanceof Defer)) Object.assign(a, next);
    if (!(caught instanceof PyValueError)) throw caught;
    error = caught.message;
  }
  Object.assign(a, next);
  return { status: 3, stdout: settledOutput(a, error), stderr: "" };
}
