// `orch_landing_preflight._landing_forge_call`: one forge operation through `--forge-state`, the
// GitHub adapter or an executable adapter, and the shape checks a live range read must pass.
import { Defer, expandUser } from "../../review/report-text.ts";
import { given, oneCall } from "../command.ts";
import type { LandArgs } from "../command.ts";
import type { LandingOptions } from "./enqueue.ts";
import { PyOSError, PyValueError } from "./errors.ts";
import { runExecutableAdapter } from "./executable.ts";
import type { AdapterOptions } from "./executable.ts";
import { checkArgv, decode } from "./gh.ts";
import type { GhContext } from "./gh.ts";
import { githubLanding } from "./github-landing.ts";
import { pyJsonLoads } from "./py-json.ts";
import type { PyJson, PyObject } from "./py-json.ts";
import { at, iterate, pyEq, pyTruthy, sortedText } from "./py-value.ts";
import { checkedRead } from "./range-check.ts";

/** The request field for each range field. */
const FIELDS = {
  repo: "repo",
  expected_base: "base",
  expected_base_ref: "base_ref",
  expected_head: "head",
};

/** What a forge call reads besides gh: a file (throwing `PyOSError`) and HOME for `~` paths. */
export interface ForgePorts {
  gh: GhContext;
  readFile: (path: string) => Uint8Array;
  home: string | undefined;
}

export interface ForgeCallOptions extends AdapterOptions, LandingOptions {
  /** A dict the trusted adapter must return unchanged; undefined or null is Python's `None`. */
  attestation?: PyJson | undefined;
  mergeQueueChecks?: PyJson | undefined;
}

/** `canonical_linked_issues`: the nonempty str refs, deduplicated and sorted. */
export function canonicalLinkedIssues(raw: PyJson | undefined): string[] {
  if (!pyTruthy(raw)) return [];
  const refs = iterate(raw).filter((ref): ref is string => typeof ref === "string" && ref !== "");
  return sortedText(new Set(refs));
}

/** `core._read_json(os.path.expanduser(path))`; any failure but a defer is unreadable. */
function forgeState(ports: ForgePorts, path: string): PyJson {
  try {
    const file = expandUser(path, ports.home);
    checkArgv([file]);
    return pyJsonLoads(decode(ports.readFile(file)), false, true);
  } catch (error) {
    if (!(error instanceof PyOSError || error instanceof PyValueError)) throw error;
    throw new PyValueError("supply a readable --forge-state JSON file");
  }
}

/** The GitHub adapter's request fields, then `github_landing`. */
function github(
  ports: ForgePorts,
  a: LandArgs,
  operation: string,
  request: Map<string, PyJson>,
  current: PyObject | null,
  options: ForgeCallOptions,
): PyJson {
  if (oneCall(a)) {
    request.set("one_call", true);
    const seen = a["_observed_landing"];
    if (operation === "read" && Array.isArray(seen) && seen.length > 0 && seen[0] === "merged")
      request.set("merged", true);
  }
  if (operation === "queue") {
    if (pyTruthy(options.mergeQueueChecks))
      request.set("merge_queue_checks", options.mergeQueueChecks ?? null);
    if (current?.has("linked_issues") === true)
      request.set(
        "expected_linked_issues",
        canonicalLinkedIssues(current.get("linked_issues")).map((s): PyJson => s),
      );
  }
  if (operation === "status") {
    request.set("admitted", pyEq(at(current ?? undefined, "decision"), "queued"));
    request.set("enqueued_at", current?.get("enqueued_at") ?? null);
  }
  return githubLanding(ports.gh, request, { ...options });
}

/** Runs `operation` (read, status, queue or merge) on the forge `a` names. */
export function landingForgeCall(
  ports: ForgePorts,
  a: LandArgs,
  operation: string,
  current: PyObject | null,
  options: ForgeCallOptions = {},
): PyJson {
  const target = a["target"] ?? null;
  if (target !== null && typeof target !== "string")
    throw new Defer("argparse gives --target as text");
  const request = new Map<string, PyJson>([
    ["operation", operation],
    ["target", target],
  ]);
  const attestation = options.attestation ?? null;
  if (attestation !== null) request.set("attestation", attestation);
  if (current !== null)
    for (const [name, key] of Object.entries(FIELDS)) request.set(name, at(current, key));
  let answer: PyJson;
  if (given(a, "forge_state")) {
    const path = a["forge_state"];
    if (typeof path !== "string") throw new Defer("Python opens a --forge-state that is not text");
    answer = forgeState(ports, path);
  } else if (a["adapter"] === "github")
    answer = github(ports, a, operation, request, current, options);
  else
    answer = runExecutableAdapter(ports.gh, a["adapter"], operation, request, current, {
      ...options,
    });
  return operation === "read" ? checkedRead(a, answer, options.attestation ?? null) : answer;
}
