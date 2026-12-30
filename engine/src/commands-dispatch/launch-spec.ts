// `_validate_launch_spec`: the problems of a launch spec, in Python's order and wording. Anything
// Python would print or decide from a value this cannot spell exactly defers.
import { readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

import { badPairs } from "../commands-routing/inputs.ts";
import { parsePme } from "../commands/review/ledger-fields.ts";
import { pyRepr } from "../core/policy-text.ts";
import { parseYaml, strip, type YamlMap, type YamlValue } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { loadCatalog, type Catalog, resolveImplementer } from "../reviewer-selection/entry.ts";
import { isPrintable } from "./pycompat.ts";
import { deferNow, deferKeepingReason } from "./result.ts";

export type LaunchRubric = {
  size: number;
  uncertainty: number;
  deps: number;
  consequences: number;
  verification: number;
  coordination: number;
};

type LaunchWorkspace = {
  strategy: "root" | "worktree" | "existing_worktree";
  present: boolean;
  base?: string;
  branch?: string;
  worktreePath?: string;
  children?: string;
};

export type ParsedLaunchSpec = {
  harness: string;
  compiled: boolean;
  role: "implementer" | "reviewer" | "orchestrator";
  title: string;
  repo: string | undefined;
  briefText: string;
  rubric: LaunchRubric;
  ladder: "auto" | readonly string[] | undefined;
  implementer: string | undefined;
  available: readonly string[];
  workspace: LaunchWorkspace;
  caps: {
    maxEscalations: number | undefined;
    maxChildrenPerPool: number | undefined;
    budget: Readonly<Record<string, number>> | undefined;
  };
  plan: string | undefined;
  multiItem: boolean;
};

export type LaunchSpec = { errors: string[] } | ParsedLaunchSpec;

const utf8 = new TextDecoder("utf-8", { fatal: true });
const decimal = pythonRegex(String.raw`[.eE]`);
const keys = (
  "version role title repo brief brief_inputs rubric ladder implementer available workspace caps " +
  "plan multi_item harness"
).split(" ");
const roles = ["implementer", "reviewer", "orchestrator"];
const rubricKeys = "size uncertainty deps consequences verification coordination".split(" ");

const isText = (value: YamlValue | undefined): value is string =>
  typeof value === "string" && strip(value) !== "";
const isCount = (value: YamlValue | undefined): value is number =>
  typeof value === "number" && value >= 0;
const absent = (value: YamlValue | undefined): value is null | undefined =>
  value === undefined || value === null;

/** Python `repr()` of a scalar or an empty list. */
function repr(value: YamlValue | undefined): string {
  if (absent(value)) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") return pyRepr(value);
  if (Array.isArray(value) && value.length === 0) return "[]";
  return deferNow("a spec value needs Python repr");
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    return deferNow("path needs Python");
  }
}

/** Python's text mode: UTF-8, with CRLF and CR read as LF. */
function readText(path: string): string {
  try {
    return utf8.decode(readFileSync(path)).replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  } catch {
    return deferNow("a launch file needs Python to read");
  }
}

function loadSpec(path: string): YamlValue {
  return parseYaml(readText(path), {
    pythonNumerals: true,
    number: (raw) => {
      if (decimal.test(raw) || !Number.isSafeInteger(Number(raw))) deferNow("spec number");
    },
  });
}

/** An optional key that must hold text when given. */
function textProblem(value: YamlValue | undefined, label: string, errors: string[]): void {
  if (!absent(value) && !isText(value)) errors.push(`${label}: must be a non-empty string`);
}

function headProblems(spec: YamlMap, errors: string[]): void {
  for (const key of spec.keys())
    if (!keys.includes(key)) errors.push(`unknown top-level key ${pyRepr(key)}`);
  const version = spec.has("version") ? spec.get("version") : 1;
  if (!absent(version) && version !== 1)
    errors.push(`version: bad value ${repr(version)} (expected 1)`);
  const role = spec.get("role");
  if (typeof role !== "string" || !roles.includes(role))
    errors.push(`role: bad value ${repr(role)} (expected ${roles.join("|")})`);
  for (const key of ["title", "repo", "harness"]) textProblem(spec.get(key), key, errors);
}

function briefProblems(spec: YamlMap, directory: string, errors: string[]): string {
  const compiled = spec.has("brief_inputs");
  if (compiled && spec.has("brief")) errors.push("use brief_inputs or brief, not both");
  const raw = spec.get(compiled ? "brief_inputs" : "brief");
  if (!isText(raw)) {
    errors.push("brief: required relative path to a non-empty brief file");
    return "";
  }
  const name = strip(raw);
  if (name.includes("\0")) deferNow("path needs Python");
  const path = isAbsolute(name) ? name : `${directory}/${name}`;
  if (!isFile(path)) {
    errors.push(`brief: file not found: ${name}`);
    return "";
  }
  const text = readText(path);
  if (strip(text) === "") errors.push(`brief: file is empty: ${name}`);
  return text;
}

function rubricProblems(spec: YamlMap, errors: string[]): void {
  const rubric = spec.get("rubric");
  const sound =
    rubric instanceof Map &&
    rubric.size === rubricKeys.length &&
    rubricKeys.every((key) => [0, 1, 2].includes(rubric.get(key) as number));
  if (!sound)
    errors.push(`rubric: must be a map with all six keys (${rubricKeys.join(", ")}) in 0..2`);
}

function ladderProblems(spec: YamlMap, errors: string[]): void {
  const ladder = spec.get("ladder");
  if (absent(ladder) || ladder === "auto") return;
  if (!Array.isArray(ladder) || ladder.length === 0) {
    errors.push(
      `ladder: bad value ${repr(ladder)} (expected auto or list of provider:model@effort)`,
    );
    return;
  }
  for (let at = 0; at < ladder.length; at++) {
    const item = ladder[at];
    // Without `allow_slash` the provider ends at a colon.
    const sound =
      typeof item === "string" &&
      parsePme(item) !== undefined &&
      item.slice(0, item.lastIndexOf("@")).includes(":");
    if (!sound)
      errors.push(`ladder[${at}]: bad entry ${repr(item)} (expected provider:model@effort)`);
  }
}

function implementerProblems(
  spec: YamlMap,
  catalog: Catalog,
  cliAvailable: string | undefined,
  errors: string[],
): void {
  const implementer = spec.get("implementer");
  if (spec.get("role") !== "reviewer") {
    textProblem(implementer, "implementer", errors);
    return;
  }
  if (!isText(implementer)) {
    errors.push("implementer: required for role reviewer");
    return;
  }
  if (resolveImplementer(catalog, implementer) === undefined) {
    const named = cliAvailable === undefined ? `${pyRepr(implementer)} is` : "model is";
    errors.push(`implementer: ${named} not in catalog.yaml`);
  }
}

function availableProblems(
  spec: YamlMap,
  cliAvailable: string | undefined,
  errors: string[],
): void {
  const raw = spec.get("available");
  let pairs: string[] = [];
  if (cliAvailable !== undefined) {
    pairs = cliAvailable.split(",");
  } else if (Array.isArray(raw)) {
    pairs = raw.map((item) => (typeof item === "string" ? item : deferNow("offer is not text")));
  } else if (typeof raw === "string") pairs = raw.split(",");
  else if (!absent(raw)) errors.push("available: must be a list of provider:model pairs");
  const offers = pairs.map((pair) => strip(pair)).filter((pair) => pair !== "");
  if (offers.length === 0) {
    errors.push("available: provide available in the spec or --available on the CLI");
    return;
  }
  if (!offers.every(isPrintable)) deferNow("offer needs Python isprintable");
  const bad = badPairs(offers);
  if (bad.length > 0) errors.push(`available: malformed provider:model entries: ${bad.join(", ")}`);
}

const workspaceKeys = "strategy base children worktree_path branch".split(" ");

function workspaceProblems(spec: YamlMap, errors: string[]): void {
  const workspace = spec.get("workspace");
  if (absent(workspace)) return;
  if (!(workspace instanceof Map)) {
    errors.push("workspace: must be a map");
    return;
  }
  for (const key of workspace.keys())
    if (!workspaceKeys.includes(key)) errors.push(`workspace: unknown key ${pyRepr(key)}`);
  const strategy = workspace.get("strategy");
  if (strategy !== "worktree" && strategy !== "root" && strategy !== "existing_worktree")
    errors.push(
      `workspace.strategy: bad value ${repr(strategy)} (expected worktree|root|existing_worktree)`,
    );
  for (const key of ["base", "worktree_path"]) {
    const needed = key === "base" ? "worktree" : "existing_worktree";
    const value = workspace.get(key);
    if (strategy === needed && !isText(value))
      errors.push(`workspace.${key}: required when strategy is ${needed}`);
    else textProblem(value, `workspace.${key}`, errors);
  }
  const children = workspace.get("children");
  if (!absent(children) && children !== "shared" && children !== "worktree")
    errors.push(`workspace.children: bad value ${repr(children)} (expected shared|worktree)`);
  textProblem(workspace.get("branch"), "workspace.branch", errors);
}

function budgetProblems(budget: YamlValue | undefined, errors: string[]): void {
  if (absent(budget)) return;
  if (!(budget instanceof Map) || budget.size === 0) {
    errors.push("caps.budget: must be a non-empty map of provider: non-negative int");
    return;
  }
  for (const provider of budget.keys()) {
    const count = budget.get(provider);
    if (!isText(provider) || !isCount(count))
      errors.push(`caps.budget[${provider}]: bad value ${repr(count)} (expected non-negative int)`);
  }
}

function capProblems(spec: YamlMap, errors: string[]): void {
  const caps = spec.get("caps");
  if (absent(caps)) return;
  if (!(caps instanceof Map)) {
    errors.push("caps: must be a map");
    return;
  }
  for (const key of caps.keys())
    if (!["max_escalations", "max_children_per_pool", "budget"].includes(key))
      errors.push(`caps: unknown key ${pyRepr(key)}`);
  const escalations = caps.get("max_escalations");
  if (!absent(escalations) && (!isCount(escalations) || escalations > 3))
    errors.push(`caps.max_escalations: bad value ${repr(escalations)} (expected int 0..3)`);
  const children = caps.get("max_children_per_pool");
  if (!absent(children) && !isCount(children))
    errors.push(
      `caps.max_children_per_pool: bad value ${repr(children)} (expected non-negative int)`,
    );
  budgetProblems(caps.get("budget"), errors);
}

function planProblems(spec: YamlMap, errors: string[]): void {
  const multi = spec.has("multi_item") ? spec.get("multi_item") : false;
  if (typeof multi !== "boolean") {
    errors.push("multi_item: use true or false");
    if (typeof multi === "object" && multi !== null) deferNow("truth of a collection");
  }
  const plan = spec.get("plan");
  const planned = !absent(plan) || Boolean(multi);
  if (planned && (spec.get("role") !== "orchestrator" || !isText(plan)))
    errors.push("plan: give a plan file for role orchestrator");
}

function readCaps(spec: YamlMap): ParsedLaunchSpec["caps"] {
  const rawCaps = spec.get("caps");
  const capsMap = rawCaps instanceof Map ? rawCaps : undefined;
  const rawBudget = capsMap?.get("budget");
  let budget: Record<string, number> | undefined;
  if (rawBudget instanceof Map) {
    budget = {};
    for (const bk of rawBudget.keys()) budget[strip(bk)] = rawBudget.get(bk) as number;
  }
  const me = capsMap?.get("max_escalations");
  const mc = capsMap?.get("max_children_per_pool");
  return {
    maxEscalations: typeof me === "number" ? me : undefined,
    maxChildrenPerPool: typeof mc === "number" ? mc : undefined,
    budget,
  };
}

function readAvailableList(spec: YamlMap, cliAvailable: string | undefined): string[] {
  if (cliAvailable !== undefined) {
    return cliAvailable
      .split(",")
      .map((item) => strip(item))
      .filter((pair) => pair !== "");
  }
  const rawAvail = spec.get("available");
  const parts = Array.isArray(rawAvail)
    ? rawAvail.map((item) => strip(typeof item === "string" ? item : deferNow("offer is not text")))
    : typeof rawAvail === "string"
      ? rawAvail.split(",").map((item) => strip(item))
      : [];
  return parts.filter((pair) => pair !== "");
}

function readWorkspace(spec: YamlMap): LaunchWorkspace {
  const raw = spec.get("workspace");
  if (!(raw instanceof Map)) return { strategy: "root", present: false };
  const strategy = raw.get("strategy") as LaunchWorkspace["strategy"];
  const base = raw.get("base");
  const branch = raw.get("branch");
  const worktreePath = raw.get("worktree_path");
  const children = raw.get("children");
  return {
    strategy,
    present: true,
    ...(isText(base) ? { base: strip(base) } : {}),
    ...(isText(branch) ? { branch: strip(branch) } : {}),
    ...(isText(worktreePath) ? { worktreePath: strip(worktreePath) } : {}),
    ...(isText(children) ? { children: strip(children) } : {}),
  };
}

function buildParsedSpec(
  path: string,
  spec: YamlMap,
  briefText: string,
  cliAvailable: string | undefined,
): ParsedLaunchSpec {
  const harness = spec.get("harness");
  const title = spec.get("title");
  const repo = spec.get("repo");
  const rawRubric = spec.get("rubric") as YamlMap;
  const rawLadder = spec.get("ladder");
  const ladder: "auto" | readonly string[] | undefined =
    rawLadder === "auto"
      ? "auto"
      : Array.isArray(rawLadder)
        ? rawLadder.map((item) => (typeof item === "string" ? item : deferNow("ladder entry")))
        : undefined;
  const rawImpl = spec.get("implementer");
  const rawPlan = spec.get("plan");
  const rawMulti = spec.has("multi_item") ? spec.get("multi_item") : false;
  return {
    harness: isText(harness) ? strip(harness) : "",
    compiled: spec.has("brief_inputs"),
    role: spec.get("role") as "implementer" | "reviewer" | "orchestrator",
    title: isText(title) ? strip(title) : (path.split("/").at(-1) ?? path),
    repo: isText(repo) ? strip(repo) : undefined,
    briefText,
    rubric: {
      size: rawRubric.get("size") as number,
      uncertainty: rawRubric.get("uncertainty") as number,
      deps: rawRubric.get("deps") as number,
      consequences: rawRubric.get("consequences") as number,
      verification: rawRubric.get("verification") as number,
      coordination: rawRubric.get("coordination") as number,
    },
    ladder,
    implementer: isText(rawImpl) ? strip(rawImpl) : undefined,
    available: readAvailableList(spec, cliAvailable),
    workspace: readWorkspace(spec),
    caps: readCaps(spec),
    plan: typeof rawPlan === "string" ? rawPlan : undefined,
    multiItem: Boolean(rawMulti),
  };
}

/** @public Used directly by the launch resolution parity tests. */
export function readLaunchSpec(
  path: string,
  cwd: string,
  catalog: Catalog,
  cliAvailable?: string,
): LaunchSpec {
  if (path.includes("\0")) deferNow("path needs Python");
  // Not normalized: `isfile("spec/")` is false.
  const target = isAbsolute(path) ? path : `${cwd}/${path}`;
  if (!isFile(target)) return { errors: [`spec file not found: ${path}`] };
  const spec = loadSpec(target);
  if (!(spec instanceof Map) || spec.size === 0)
    return { errors: [`${path}: must be a non-empty YAML map`] };
  const errors: string[] = [];
  headProblems(spec, errors);
  const briefText = briefProblems(spec, dirname(resolve(cwd, path)), errors);
  rubricProblems(spec, errors);
  ladderProblems(spec, errors);
  implementerProblems(spec, catalog, cliAvailable, errors);
  availableProblems(spec, cliAvailable, errors);
  workspaceProblems(spec, errors);
  capProblems(spec, errors);
  planProblems(spec, errors);
  if (errors.length > 0) return { errors };
  return buildParsedSpec(path, spec, briefText, cliAvailable);
}

export function readCatalogSpec(
  path: string,
  cwd: string,
  catalogPath: string,
  assetsPath: string,
  available?: string,
): LaunchSpec {
  let catalog;
  try {
    catalog = loadCatalog(catalogPath, assetsPath);
  } catch (error) {
    return deferKeepingReason(error, "the catalog needs Python");
  }
  return readLaunchSpec(path, cwd, catalog, available);
}
