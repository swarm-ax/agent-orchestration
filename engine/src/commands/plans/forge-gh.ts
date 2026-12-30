// The forge reads behind `.forge-states.json`: `_github_graphql` and `_github_states`
// (orch_item_refs.py). `gh` runs as an argv array, never through a shell.
import { issueFields } from "../../backlog/config.ts";
import { UnsupportedBacklog } from "../../backlog/identity.ts";
import type { Exec } from "../../core/git-exec.ts";
import { JsonDecodeError } from "../landing/forge/errors.ts";
import { probeGh } from "../landing/forge/gh-node.ts";
import { launchOf, type GhContext } from "../landing/forge/gh.ts";
import { isDict, isList, pyJsonLoads } from "../landing/forge/py-json.ts";
import type { PyJson, PyObject } from "../landing/forge/py-json.ts";
import { pyTruthy } from "../landing/forge/py-value.ts";
import { deferNow } from "../shared/result.ts";

export interface ForgeContext {
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  assetsPath: string;
  exec: Exec;
  probe?: GhContext["probe"];
}
export interface ForgeOptions {
  ttlSeconds: number;
  batchSize: number;
  timeoutSeconds: number;
}
export const EMPTY: PyObject = new Map();
export const map = (value: PyJson | undefined): PyObject => (isDict(value) ? value : EMPTY);
export const merged = <V = PyJson>(...parts: ReadonlyMap<string, V>[]): Map<string, V> =>
  new Map(parts.flatMap((part) => [...part]));

function maybeUtf32(bytes: Uint8Array): string | undefined {
  if (bytes.length < 4) return undefined;
  const a = bytes[0];
  const b = bytes[1];
  const c = bytes[2];
  const d = bytes[3];
  const bom32le = a === 255 && b === 254 && c === 0 && d === 0;
  const bom32be = a === 0 && b === 0 && c === 254 && d === 255;
  const little = bom32le || (a !== 0 && b === 0 && c === 0 && d === 0);
  if (little || bom32be || (a === 0 && b === 0)) {
    return decodeUtf32(bytes, little, bom32le || bom32be ? 4 : 0);
  }
  return undefined;
}

function decodeUtf32(bytes: Uint8Array, little: boolean, start: number): string {
  if ((bytes.length - start) % 4 !== 0) return "";
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const points: string[] = [];
  try {
    for (let at = start; at + 4 <= bytes.length; at += 4)
      points.push(String.fromCodePoint(view.getUint32(at, little)));
  } catch {
    return "";
  }
  return points.join("");
}

/** The encodings detected by Python's json.loads on bytes. */
function decodeJsonBytes(bytes: Uint8Array): string {
  const utf32 = maybeUtf32(bytes);
  if (utf32 !== undefined) return utf32;
  if (bytes.length < 2) return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const a = bytes[0];
  const b = bytes[1];
  const bom16 = (a === 255 && b === 254) || (a === 254 && b === 255);
  const encoding = bom16
    ? a === 255
      ? "utf-16le"
      : "utf-16be"
    : a === 0
      ? "utf-16be"
      : b === 0
        ? "utf-16le"
        : "utf-8";
  return new TextDecoder(encoding, { fatal: true }).decode(bytes);
}

/** One `gh api graphql` run: its exit status and JSON object, or nothing when there is none. */
function runGh(
  ctx: ForgeContext,
  options: ForgeOptions,
  repo: string,
  query: string,
  variables: readonly string[],
): { status: number; payload: PyObject } | undefined {
  const [owner, name, ...rest] = repo.split("/");
  if (owner === undefined || name === undefined || rest.length > 0)
    return deferNow("Python raises on this repository name");
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(ctx.env)) if (value !== undefined) env[key] = value;
  env["GH_PROMPT_DISABLED"] = "1";
  const args = ["api", "graphql", "--hostname", "github.com", "-f", `query=${query}`];
  args.push("-f", `owner=${owner}`, "-f", `name=${name}`, ...variables);
  // Python's `subprocess.run` raises on these before gh runs.
  if (args.some((arg) => !arg.isWellFormed() || arg.includes("\0"))) return undefined;
  if (launchOf(ctx.probe ?? probeGh, ctx.cwd, env["PATH"], "gh") !== "runs") return undefined;
  const outcome = ctx.exec({
    file: "gh",
    args,
    cwd: ctx.cwd,
    env,
    timeoutMs: options.timeoutSeconds * 1000,
    input: new Uint8Array(),
  });
  if (outcome.kind !== "exit") return undefined;
  let payload: PyObject;
  try {
    const text = decodeJsonBytes(outcome.stdout);
    payload = map(pyJsonLoads(text));
  } catch (error) {
    if (error instanceof JsonDecodeError || error instanceof TypeError) return undefined;
    throw error;
  }
  return { status: outcome.status, payload };
}

/** `_github_graphql`: the repository's nodes, or nothing when the forge does not answer. A
 * `combined` query keeps its open issues when only its closed-issue search failed. */
export function graphql(
  ctx: ForgeContext,
  options: ForgeOptions,
  repo: string,
  query: string,
  variables: readonly string[],
  { strict = false, combined = false } = {},
): PyObject {
  const reply = runGh(ctx, options, repo, query, variables);
  if (reply === undefined) return EMPTY;
  const { status, payload } = reply;
  const errors = payload.get("errors");
  const searchError =
    combined &&
    isList(errors) &&
    errors.length > 0 &&
    errors.every((error) => {
      const path = map(error).get("path");
      return isList(path) && path[0] === "search";
    });
  if (strict && (status !== 0 || pyTruthy(errors)) && !searchError) return EMPTY;
  const data = map(payload.get("data"));
  const nodes = merged(map(data.get("repository")));
  const search = data.get("search");
  if (search !== undefined && !searchError) nodes.set("search", search);
  return nodes;
}

export const priorityFields = (body: string): PyObject => {
  try {
    const out = new Map<string, PyJson>();
    issueFields(body).forEach((v, k) => out.set(k, v));
    return out;
  } catch (error) {
    if (error instanceof UnsupportedBacklog) return deferNow(error.message);
    throw error;
  }
};

/** `_github_states`: one query per batch, keeping the states a partial response still names. */
export function githubStates(
  ctx: ForgeContext,
  options: ForgeOptions,
  repo: string,
  numbers: readonly number[],
): Map<number, PyObject> {
  const fields = numbers
    .map(
      (n) =>
        `r${n}: issueOrPullRequest(number:${n}) { ... on Issue { issueState: state createdAt body } ` +
        "... on PullRequest { pullState: state } }",
    )
    .join(" ");
  const query = `query($owner:String!,$name:String!) { repository(owner:$owner,name:$name) { ${fields} } }`;
  const nodes = graphql(ctx, options, repo, query, []);
  const result = new Map<number, PyObject>();
  for (const n of numbers) {
    const node = map(nodes.get(`r${n}`));
    const pull = node.get("pullState");
    const state = pyTruthy(pull) ? pull : node.get("issueState");
    if (state !== "OPEN" && state !== "CLOSED" && state !== "MERGED") continue;
    const found = new Map<string, PyJson>([["state", state.toLowerCase()]]);
    const body = node.get("body");
    if (typeof body === "string") found.set("priority_fields", priorityFields(body));
    const created = node.get("createdAt");
    if (typeof created === "string") found.set("created_at", created);
    result.set(n, found);
  }
  return result;
}
