// The GitHub landing adapter's operations (orch_landing `github_landing`): read the live range,
// read the queue status, refuse a direct merge, or check the range before the enqueue. Each
// failure raises the class and text Python raises, named after the read in flight.
import { CHANGED, enqueue } from "./enqueue.ts";
import type { LandingOptions } from "./enqueue.ts";
import {
  LandingRetry,
  PyAttributeError,
  PyTypeError,
  PyUnicodeError,
  PyValueError,
} from "./errors.ts";
import { commandError } from "./forge-text.ts";
import { gh } from "./gh.ts";
import type { GhContext } from "./gh.ts";
import { githubStatus } from "./github-status.ts";
import { isDict, isList } from "./py-json.ts";
import type { PyJson, PyObject } from "./py-json.ts";
import { at, pyEq, pyStr, pyTruthy } from "./py-value.ts";
import { TARGET, unreadable } from "./snapshot.ts";

// `quote`'s always safe bytes, and the `safe="/"` the ref path adds.
const SAFE = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_.-~/";

interface Target {
  host: string;
  slug: string;
  number: string;
  target: string;
}

/** `quote(text, safe="/")`: the UTF-8 bytes, each one outside `SAFE` as `%XX`. */
function quote(text: string): string {
  if (!text.isWellFormed()) throw new PyUnicodeError("'utf-8' codec can't encode a surrogate");
  let quoted = "";
  for (const byte of new TextEncoder().encode(text)) {
    const char = String.fromCharCode(byte);
    quoted += SAFE.includes(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return quoted;
}

/** `str(value)` in the canonical check; a list or dict prints as "", since neither its `repr`
 * brackets nor an empty name match the target. */
const printed = (value: PyJson): string => (isList(value) || isDict(value) ? "" : pyStr(value));

/** The base repository and `HOST/OWNER/REPO` as the forge names them; a pull for another target
 * is a `ValueError`. */
function canonicalRepo(where: Target, pull: PyObject, base: PyJson): [string, string] {
  const baseRepo = printed(at(at(base, "repo"), "full_name"));
  const canonical = `${where.host.toLowerCase()}/${baseRepo}`;
  if (`${canonical}#${printed(at(pull, "number"))}` !== where.target)
    throw new PyValueError(
      "use the canonical GitHub repository and pull number returned by the forge",
    );
  return [baseRepo, canonical];
}

/** The read, queue and merge operations after the target check; `step` names the read in flight. */
function landing(
  ctx: GhContext,
  where: Target,
  operation: string,
  request: PyObject,
  options: LandingOptions,
  step: { name: string },
): PyJson {
  const timing = { timeout: options.timeout, deadline: options.deadline };
  const pull = gh(ctx, where.host, [`repos/${where.slug}/pulls/${where.number}`], timing);
  const base = at(pull, "base");
  const [baseRepo, canonical] = canonicalRepo(where, pull, base);
  const branch = at(base, "ref");
  const range = (tip: PyJson) =>
    new Map<string, PyJson>([
      ["repo", canonical],
      ["target", where.target],
      ["base", tip],
      ["base_ref", branch],
      ["head", at(at(pull, "head"), "sha")],
    ]);
  if (operation === "read" && pyTruthy(request.get("merged") ?? null)) {
    if (pull.get("merged") !== true)
      throw new PyValueError("GitHub no longer reports the pull request as merged");
    return range(at(base, "sha"));
  }
  const open = pyEq(at(pull, "state"), "open");
  if (!open || pyTruthy(at(pull, "draft")))
    throw new LandingRetry(
      `GitHub pre-check failed (${open ? "PR is a draft" : "PR is closed"}); make the PR open and ready`,
    );
  if (typeof branch !== "string") throw new PyTypeError("can only concatenate str to str");
  const escaped = quote(`heads/${branch}`);
  step.name = "read the target branch tip";
  const ref = gh(ctx, where.host, [`repos/${baseRepo}/git/ref/${escaped}`], timing);
  if (
    !pyEq(at(ref, "ref"), `refs/heads/${branch}`) ||
    !pyEq(at(at(ref, "object"), "type"), "commit")
  )
    throw new PyValueError("read the exact GitHub base branch ref before landing");
  const state = range(at(at(ref, "object"), "sha")).set("draft", at(pull, "draft"));
  if (operation === "read") {
    const body = pull.get("body");
    if (typeof body === "string") state.set("body", body);
    return state;
  }
  const fields: [string, string][] = [
    ["repo", "repo"],
    ["base_ref", "expected_base_ref"],
    ["head", "expected_head"],
  ];
  if (operation !== "queue" || options.verifyBase === undefined)
    fields.push(["base", "expected_base"]);
  if (fields.some(([key, field]) => !pyEq(state.get(key), at(request, field))))
    throw new LandingRetry(CHANGED);
  if (operation === "merge")
    throw new PyValueError(
      "GitHub direct merge cannot condition on the target tip; use the repository merge queue " +
        "or rerun land-check with --adapter pointing to a target-conditional executable",
    );
  step.name = "read the PR node ID";
  const at3 = [where.host, where.slug, where.number] as const;
  return enqueue(ctx, at3, request, at(pull, "node_id"), branch, options);
}

/** `github_landing(request, merge_method, ...)`: the read, status, queue or merge operation of
 * the request's target. Python takes a merge method and never reads it, so it is not here. */
export function githubLanding(
  ctx: GhContext,
  request: PyObject,
  options: LandingOptions = {},
): PyJson {
  const operation = at(request, "operation");
  if (typeof operation !== "string" || !["read", "merge", "queue", "status"].includes(operation))
    throw new PyValueError("use read, merge, queue or status");
  const target = at(request, "target");
  if (typeof target !== "string") throw new PyTypeError("expected string or bytes-like object");
  const [, host = "", slug = "", number = ""] = TARGET.exec(target) ?? [];
  if (host === "") throw new PyValueError("pass a GitHub target as HOST/OWNER/REPO#NUMBER");
  const step = { name: "read the pull request" };
  try {
    if (operation === "status") {
      const read = { timeout: options.timeout, deadline: options.deadline };
      return githubStatus(ctx, host, slug, number, request, { ...read, allowStatusFallback: true });
    }
    return landing(ctx, { host, slug, number, target }, operation, request, options, step);
  } catch (error) {
    const garbled = error instanceof PyUnicodeError || error instanceof PyAttributeError;
    if (!unreadable(error) && !garbled) throw error;
    const reason = commandError(error);
    if (operation === "status") throw new PyValueError(`GitHub queue status failed: ${reason}`);
    const failed =
      operation === "queue"
        ? "GitHub enqueue pre-check failed"
        : operation === "read"
          ? "GitHub pre-check failed"
          : "GitHub merge pre-check failed";
    throw new LandingRetry(`${failed} (${step.name}): ${reason}`);
  }
}
