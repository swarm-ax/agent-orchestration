// F15.2-F15.5, `orch_landing_once._confirm_admission`, `_read_admission`, `_save_admission` and
// `_removed_from_queue`: a queued or merged status settles a reviewed one-call landing only on the
// admitted range, and a removal names the retry. `a` is the namespace record the landing copies,
// which these update as Python's do.
import { isAscii, shellQuote } from "../../../commands-dispatch/pycompat.ts";
import { Defer } from "../../review/report-text.ts";
import { admissionPath } from "../args.ts";
import { landCheckCommand, optStr } from "../command.ts";
import type { LandArgs } from "../command.ts";
import type { Admission, AdmissionPorts } from "./admission-ports.ts";
import { PyOSError, PyTypeError, PyValueError } from "./errors.ts";
import { pyDumps } from "./executable.ts";
import { pyIsPrintable } from "./forge-text.ts";
import { isDict, isList, PyFloat, PyInt, type PyJson, type PyObject } from "./py-json.ts";
import { pyEq, pyStr } from "./py-value.ts";

/** `_LandingSettled(status)`: the forge already reports this invocation's terminal outcome. */
export class LandingSettled extends Error {
  readonly status: string;
  constructor(status: string) {
    super(status);
    this.status = status;
  }
}

/** `_read_admission`: the admission file as a dict; an unreadable file or another value is empty. */
export function readAdmission(ports: AdmissionPorts, path: string): PyObject {
  try {
    const cached = ports.files.readJson(path);
    return isDict(cached) ? cached : new Map();
  } catch (error) {
    if (error instanceof PyOSError || error instanceof PyValueError) return new Map();
    throw error;
  }
}

/** `_save_admission`: the reviewed head and base branch, or an advisory when the file is not
 * writable. */
export function saveAdmission(
  ports: AdmissionPorts,
  admission: Admission,
  current: PyObject,
): void {
  const [head, baseRef] = [current.get("head"), current.get("base_ref")];
  if (head === undefined || baseRef === undefined)
    throw new Defer("Python raises KeyError for a reviewed range without head or base_ref");
  const text =
    pyDumps(
      new Map([
        ["head", head],
        ["base_ref", baseRef],
      ]),
    ) + "\n";
  try {
    ports.files.atomicText(admissionPath(admission.raw, admission.ledgerRealpath), text);
  } catch (error) {
    if (!(error instanceof PyOSError)) throw error;
    ports.out("advisory: restore ledger write access to remember the admitted reviewed head");
  }
}

/** `_review_fix_command(a, _default_repo_dir(a.repo or "."), a.repo_name, a.target, head=head)`. */
export function reviewFixAt(ports: AdmissionPorts, a: LandArgs, head: PyJson): string {
  const repo = optStr(a, "repo") ?? "";
  const root = ports.repoDir(repo === "" ? "." : repo);
  return ports.reviewFix(a, root, a["repo_name"], a["target"], null, head);
}

/** What `_confirm_admission` and `_save_admission` read once the forge answered: `--head` and the
 * ranges' `head` and `base_ref`. They are checked before the forge call, so that a Defer comes
 * first (Python may not reach them). */
export function beforeForge(
  a: Record<string, unknown>,
  ranges: readonly (PyObject | null)[],
): void {
  if (!isAscii(optStr(a, "head") ?? "")) throw new Defer("a non-ASCII --head");
  for (const range of ranges)
    if (range !== null && (!range.has("head") || !range.has("base_ref")))
      throw new Defer("Python raises KeyError for a range without head or base_ref");
}

/** `type(value).__name__` of a JSON value that is not text. */
function pyTypeName(value: PyJson): string {
  if (value === null) return "NoneType";
  if (typeof value === "number" || value instanceof PyInt) return "int";
  if (typeof value === "boolean") return "bool";
  if (value instanceof PyFloat) return "float";
  return isList(value) ? "list" : "dict";
}

/** `_confirm_admission(core, a, status, head, branch, reviewed)`: an unreviewed status records what
 * it observed; a reviewed one on the admitted range settles; anything else asks for a review fix. */
export function confirmAdmission(
  ports: AdmissionPorts,
  a: Record<string, unknown>,
  admission: Admission,
  status: string,
  head: PyJson,
  branch: PyJson,
  reviewed: PyObject | null,
): void {
  const admitted =
    reviewed !== null && reviewed.size > 0
      ? reviewed
      : readAdmission(ports, admissionPath(admission.raw, admission.ledgerRealpath));
  const requested = optStr(a, "head") ?? "";
  if (!isAscii(requested)) throw new Defer("a non-ASCII --head");
  if (requested === "" || pyEq(head, requested.toLowerCase())) {
    if (reviewed === null) {
      a["_observed_landing"] = [status, head];
      return;
    }
    const range = [admitted.get("head") ?? null, admitted.get("base_ref") ?? null];
    if (pyEq(head, range[0] ?? null) && pyEq(branch, range[1] ?? null)) {
      ports.validateEffect(reviewed);
      saveAdmission(ports, admission, reviewed);
      throw new LandingSettled(status);
    }
  }
  const message = `${status} head ${pyStr(head)} on ${pyStr(branch)} does not match the admitted reviewed range`;
  a["_landing_recovery"] = reviewFixAt(ports, a, head);
  throw new PyValueError(message);
}

/** `_removed_from_queue(core, a, reason, event_id)`: the retry for a stable removal id, else the
 * executable adapter to fix. A reason that is not text raises Python's `TypeError`: a list takes
 * `+=` and fails only the concatenation. */
export function removedFromQueue(
  a: Record<string, unknown>,
  reason: PyJson,
  eventId: PyJson,
): never {
  let why = reason;
  if (
    typeof eventId === "string" &&
    eventId !== "" &&
    pyIsPrintable(eventId) &&
    !eventId.startsWith("-")
  )
    a["_landing_recovery"] = landCheckCommand(a, ["--retry-removed", eventId], ["head", "base"]);
  else if (a["adapter"] !== "github") {
    const adapter = a["adapter"];
    if (typeof adapter !== "string") throw new Defer("shlex.quote needs an adapter that is text");
    a["_landing_recovery"] = '"${EDITOR:-vi}" ' + shellQuote(adapter);
    if (typeof why === "string")
      why += "; make the adapter report a stable removal_id before retrying";
    else if (!isList(why))
      throw new PyTypeError(`unsupported operand type(s) for +=: '${pyTypeName(why)}' and 'str'`);
  }
  if (typeof why !== "string")
    throw new PyTypeError(`can only concatenate str (not "${pyTypeName(why)}") to str`);
  throw new PyValueError("removed from the merge queue: " + why);
}
