// F9.1-F9.10, `orch_landing_preflight._read_landing_range`: the live range the landing reads from
// the forge, checked against the checkout, the one-call GitHub state or adapter admission, and
// `--ref`. The forge read, the checkout remotes, the one-call flow and the GitHub closing issues are
// ports; `a` is the namespace record the landing copies, which the read updates as Python's does,
// unless it defers: Python then runs the same command on the `a` it was given.
import { Defer } from "../../review/report-text.ts";
import { forgeRef, parseForgeItem, type ForgeItem } from "../forge-item.ts";
import { normalizeCanonicalTarget } from "../preflight-args.ts";
import { refNamesTarget } from "../ref-target.ts";
import { LandingInvariant, PendingRequiredChecks, PyValueError } from "./errors.ts";
import type { PyJson, PyObject } from "./py-json.ts";
import { at, iterate, pyEq, pyTruthy } from "./py-value.ts";
import { landingRetry } from "./queue-text.ts";
import { RecoverableError } from "./range-check.ts";
import { landingRefKey } from "./ref-key.ts";

const CHECKOUT =
  "choose a checkout remote whose effective fetch URL matches the canonical forge repository";

/** What the range read asks of the rest of the landing. A port writes only to the record it is
 * handed, which is the read's working copy of `a`. */
export interface RangeReadPorts {
  /** `_landing_forge_call(core, a, "read", deadline=a._wait_checks_deadline)`: the checked range. */
  read(a: Readonly<Record<string, unknown>>): PyObject;
  /** `core._checkout_has_forge_repo(root, repo)`. */
  hasForgeRepo(root: string, repo: string): boolean;
  /** `orch_landing_once._github_landing_state(core, a, deadline=...)`: head, base ref and linked
   * issues. It may set `a._landing_recovery` before it raises, as Python's does. */
  oneCallState(a: Record<string, unknown>): readonly [PyJson, PyJson, readonly PyJson[]];
  /** `orch_landing_once._adapter_admission(core, a, current, deadline=...)`. */
  adapterAdmission(a: Record<string, unknown>, current: PyObject): void;
  /** `orch_landing.github_closing_issues(ref, expected_head=..., expected_base_ref=...)`. */
  closingIssues(ref: string, head: PyJson, baseRef: PyJson): readonly PyJson[];
}

/** The range and its item. */
export interface LandingRange {
  readonly item: ForgeItem;
  readonly current: PyObject;
}

/** `_landing_checkout(core, root, repo)`. */
function checkout(ports: RangeReadPorts, root: string, repo: string): void {
  if (!ports.hasForgeRepo(root, repo)) throw new PyValueError(CHECKOUT);
}

/** Linked issues as text, which is all `landing_ref_key` parses. */
function texts(issues: readonly PyJson[]): string[] {
  if (!issues.every((issue) => typeof issue === "string"))
    throw new Defer("Python's ForgeItem.parse decides a linked issue that is not text");
  return issues.map((issue): string => issue);
}

/** F9.4: the read, and the error Python raises when it fails. */
function read(ports: RangeReadPorts, a: Record<string, unknown>, oneCall: boolean): PyObject {
  try {
    return ports.read(a);
  } catch (error) {
    if (!(error instanceof PyValueError)) throw error;
    // Python's check set `a._landing_recovery` before it raised.
    if (error instanceof RecoverableError) a["_landing_recovery"] = error.recovery;
    const retry = landingRetry(a, error);
    if (error instanceof PendingRequiredChecks) {
      if (oneCall && retry !== null) {
        a["_landing_recovery"] = retry;
        error.recovery = retry;
      }
      throw error;
    }
    if (oneCall && a["adapter"] === "github") {
      a["_landing_recovery"] = retry;
      ports.oneCallState(a);
    } else if (retry !== null) throw new PyValueError(`${error.message}; retry with ${retry}`);
    throw error;
  }
}

/** F9.10: a receipt-mode `--ref` must name the read's item. */
function namesItem(a: Readonly<Record<string, unknown>>, ref: string): boolean {
  if (normalizeCanonicalTarget(ref) === null) return false;
  if (!pyTruthy(a["adapter"] as PyJson) && normalizeCanonicalTarget(a["ref"]) === null)
    return false;
  return refNamesTarget(ref, a["ref"]);
}

/** `_read_landing_range(core, a, repo_dir, one_call)`: the read runs on a copy of `a`, whose writes,
 * the ports' included, reach `a` when it returns or raises Python's error, and are dropped when it
 * defers. */
export function readLandingRange(
  ports: RangeReadPorts,
  a: Record<string, unknown>,
  repoDir: string,
  oneCall: boolean,
): LandingRange {
  const draft = { ...a };
  let keep = true;
  try {
    return readRange(ports, draft, repoDir, oneCall);
  } catch (error) {
    if (error instanceof Defer) keep = false;
    throw error;
  } finally {
    if (keep) Object.assign(a, draft);
  }
}

function readRange(
  ports: RangeReadPorts,
  a: Record<string, unknown>,
  repoDir: string,
  oneCall: boolean,
): LandingRange {
  const github = a["adapter"] === "github";
  let live: readonly [PyJson, PyJson] | null = null;
  if (oneCall) {
    if (typeof a["target"] !== "string")
      throw new LandingInvariant("a one-call target that is not text");
    const target = parseForgeItem(a["target"]);
    if (target === undefined)
      throw new PyValueError("pass a canonical --target HOST/REPO-PATH#ITEM");
    checkout(ports, repoDir, target.repo);
    if (github) {
      const [head, branch, issues] = ports.oneCallState(a);
      live = [head, branch];
      a["_linked_issues"] = [...issues];
    }
  }
  let current = read(ports, a, oneCall);
  const named = at(current, "target");
  if (typeof named !== "string") throw new LandingInvariant("a read target that is not text");
  const item = parseForgeItem(named);
  if (item === undefined || item.repo !== at(current, "repo"))
    throw new PyValueError("use a canonical target HOST/REPO-PATH#ITEM in the forge repository");
  checkout(ports, repoDir, item.repo);
  const ref = forgeRef(item);
  if (oneCall) {
    if (live !== null) {
      // Python builds both tuples before it compares them.
      const seen = [at(current, "head"), at(current, "base_ref")] as const;
      if (!pyEq(live[0], seen[0]) || !pyEq(live[1], seen[1]))
        throw new PyValueError("PR head or target changed while reading the live range");
      current = new Map(current).set("linked_issues", [...iterate(a["_linked_issues"] as PyJson)]);
    } else {
      ports.adapterAdmission(a, current);
      a["_linked_issues"] = [...iterate(current.get("linked_issues") ?? [])];
    }
    const key = landingRefKey(item, texts(iterate(a["_linked_issues"] as PyJson)));
    if (key(a["ref"]) !== key(ref))
      throw new PyValueError("use the PR ref or a forge-confirmed linked issue with --ref");
    return { item, current };
  }
  if (github && !pyTruthy(a["forge_state"] as PyJson)) {
    const issues = ports.closingIssues(ref, at(current, "head"), at(current, "base_ref"));
    current = new Map(current).set("linked_issues", [...issues]);
  }
  if (a["ref"] !== ref && !namesItem(a, ref))
    throw new PyValueError("use the same canonical forge item for --ref and --target");
  return { item, current };
}
