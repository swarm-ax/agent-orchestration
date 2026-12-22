// The checks `_landing_forge_call` makes on a read: the attestation the trusted adapter echoes,
// GitHub's canonical spelling, the exact range fields, and the linked issues.
import { shellQuote } from "../../../commands-dispatch/pycompat.ts";
import { pythonRegex } from "../../../parity/regex.ts";
import { given, oneCall, optStr } from "../command.ts";
import type { LandArgs } from "../command.ts";
import { parseForgeItem } from "../forge-item.ts";
import { normalizeCanonicalTarget } from "../preflight-args.ts";
import { PyValueError } from "./errors.ts";
import { isDict, isList } from "./py-json.ts";
import type { PyJson, PyObject } from "./py-json.ts";
import { pyEq, sameItem } from "./py-value.ts";

const SHAPE =
  "make the forge adapter return a canonical repo, matching target, base ref, and full base and head SHAs";
const LINKED =
  "make the forge adapter return linked_issues as canonical HOST/REPO-PATH#ITEM strings";
const ATTESTED =
  "verify the live review attestation for this forge item with the trusted executable adapter";
const RANGE = ["repo", "target", "base", "base_ref", "head"];
const EXTRA = ["draft", "checks", "merge_queue", "linked_issues", "body"];
const NO_SPACE = pythonRegex(String.raw`^[^\s]+\Z`);
const COMMIT_SHA = pythonRegex(String.raw`^[0-9a-f]{40}(?:[0-9a-f]{24})?\Z`);

/** A `ValueError` after which one-call landing prints `recovery` (`a._landing_recovery`). */
export class RecoverableError extends PyValueError {
  readonly recovery: string;
  constructor(message: string, recovery: string) {
    super(message);
    this.recovery = recovery;
  }
}

/** `current.pop("attestation", None) != attestation` fails the read; the echo leaves the range. */
function withoutAttestation(answer: PyJson, attestation: PyJson): PyJson {
  if (attestation === null) return answer;
  const returned = isDict(answer) ? (answer.get("attestation") ?? null) : null;
  const same = isDict(attestation) || isList(attestation) ? sameItem : pyEq;
  if (!isDict(answer) || !same(returned, attestation)) throw new PyValueError(ATTESTED);
  return new Map([...answer].filter(([key]) => key !== "attestation"));
}

/** A GitHub read naming the target in another case takes the target's spelling. */
function githubSpelling(current: PyJson, target: string | undefined): PyJson {
  if (!isDict(current) || target === undefined || !target.startsWith("github.com/")) return current;
  const repo = current.get("repo");
  if (normalizeCanonicalTarget(current.get("target"))?.canonical !== target) return current;
  const spelled = target.slice(0, target.indexOf("#"));
  if (typeof repo !== "string" || repo.toLowerCase() !== spelled) return current;
  return new Map(current).set("repo", spelled).set("target", target);
}

/** The read's checks: the attestation, GitHub's canonical spelling, the range and its issues. */
export function checkedRead(a: LandArgs, answer: PyJson, attestation: PyJson): PyObject {
  const target = optStr(a, "target");
  const current = githubSpelling(withoutAttestation(answer, attestation), target);
  if (!isDict(current) || !rangeShape(current, target)) throw new PyValueError(SHAPE);
  const issues = current.has("linked_issues") ? current.get("linked_issues") : [];
  if (!isList(issues) || issues.some((ref) => typeof ref !== "string" || !parseForgeItem(ref))) {
    const path = given(a, "forge_state") ? a["forge_state"] : a["adapter"];
    if (oneCall(a) && typeof path === "string" && path !== "")
      throw new RecoverableError(LINKED, '"${EDITOR:-vi}" ' + shellQuote(path));
    throw new PyValueError(LINKED);
  }
  return current;
}

/** The range fields exactly, as nonblank text: one-word repo and base ref, full SHAs. */
function rangeShape(current: PyObject, target: string | undefined): boolean {
  const keys = [...current.keys()].filter((key) => !EXTRA.includes(key));
  if (keys.length !== RANGE.length || !RANGE.every((key) => keys.includes(key))) return false;
  const field = (key: string): string => {
    const value = current.get(key);
    return typeof value === "string" ? value : "";
  };
  if (RANGE.some((key) => field(key) === "")) return false;
  const queue = current.has("merge_queue") ? current.get("merge_queue") : false;
  if (typeof queue !== "boolean" || field("target") !== target) return false;
  return (
    NO_SPACE.test(field("repo")) &&
    NO_SPACE.test(field("base_ref")) &&
    COMMIT_SHA.test(field("base")) &&
    COMMIT_SHA.test(field("head"))
  );
}
