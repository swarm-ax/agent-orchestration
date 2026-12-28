import { lstatSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { badPairs, parseRung } from "../commands-routing/inputs.ts";
import { loadAssets, parseYaml, type YamlMap, type YamlValue } from "../core/entry.ts";
import { splitLines, strip, stripComment, unquoted } from "../core/yaml.ts";
import { isAscii, pyStrip } from "./pycompat.ts";
import { deferNow, type DispatchEnv } from "./result.ts";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const LAUNCH_KEYS = [
  "version",
  "role",
  "title",
  "repo",
  "brief",
  "brief_inputs",
  "rubric",
  "ladder",
  "implementer",
  "available",
  "workspace",
  "caps",
  "plan",
  "multi_item",
  "harness",
];
const RUBRIC_KEYS = ["size", "uncertainty", "deps", "consequences", "verification", "coordination"];
const VALID_ROLES = ["implementer", "reviewer", "orchestrator"];
const WORKSPACE_KEYS = ["strategy", "base", "children", "worktree_path", "branch"];
const STRATEGIES = ["worktree", "root", "existing_worktree"];
const CAPS_KEYS = ["max_escalations", "max_children_per_pool", "budget"];
const YAML11_SPECIAL = new Set(["y", "n", "yes", "no", "on", "off", "true", "false", "null"]);

export type LaunchSpecSummary = {
  harness: string;
  compiled: boolean;
};

function readUtf8File(filePath: string): string {
  let bytes: Buffer;
  try {
    if (!statSync(filePath).isFile()) deferNow("spec path is not a regular file");
    bytes = readFileSync(filePath);
  } catch {
    return deferNow("spec or brief file unreadable");
  }
  try {
    return utf8.decode(bytes);
  } catch {
    return deferNow("not UTF-8");
  }
}

function checkPlainScalar(text: string): void {
  const lower = text.toLowerCase();
  if (YAML11_SPECIAL.has(lower) || lower === ".inf" || lower === "-.inf" || lower === ".nan") {
    deferNow("YAML scalar needs Python");
  }
}

function checkFlowBalance(text: string): void {
  const stack: string[] = [];
  for (const rawLine of splitLines(text.startsWith("\ufeff") ? text.slice(1) : text)) {
    const line = strip(stripComment(rawLine));
    if (line === "" || line.startsWith("#") || line.startsWith("%YAML ")) continue;
    for (const i of unquoted(line)) {
      const ch = line[i];
      if (ch === "[" || ch === "{") stack.push(ch);
      else if (ch === "]" || ch === "}") {
        const expected = ch === "]" ? "[" : "{";
        if (stack.pop() !== expected) deferNow("unbalanced flow bracket needs Python");
      }
    }
  }
  if (stack.length > 0) deferNow("unbalanced flow bracket needs Python");
}

function checkNoLeadingQuote(value: YamlValue): void {
  if (typeof value === "string") {
    if (value.startsWith("'") || value.startsWith('"')) deferNow("unclosed quote needs Python");
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) checkNoLeadingQuote(item);
    return;
  }
  if (value instanceof Map) {
    value.forEach((v, k) => {
      if (k.startsWith("'") || k.startsWith('"')) deferNow("unclosed quote needs Python");
      checkNoLeadingQuote(v);
    });
  }
}

function parseSpecMap(specPath: string): YamlMap {
  const text = readUtf8File(specPath);
  checkFlowBalance(text);
  const parsed = parseYaml(text, {
    plain: checkPlainScalar,
    discarded: () => deferNow("launch spec has duplicate or trailing entries"),
    number: (raw) => {
      if (raw === "-0") deferNow("negative zero literal needs Python");
    },
    wholeDecimal: (_parent, _key, decimal) => {
      if (decimal) deferNow("decimal literal needs Python");
    },
  });
  if (!(parsed instanceof Map) || parsed.size === 0) deferNow("launch spec is not a non-empty map");
  checkNoLeadingQuote(parsed);
  return parsed;
}

function isNonEmptyStr(value: YamlValue | undefined): value is string {
  return typeof value === "string" && isAscii(value) && pyStrip(value) !== "";
}

function isNonNegInt(value: YamlValue | undefined): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function requireKnownKeys(map: YamlMap, allowed: readonly string[], label: string): void {
  map.forEach((_value, key) => {
    if (!allowed.includes(key)) deferNow(`${label} has unknown key`);
  });
}

function validateBriefFile(specPath: string, raw: YamlValue | undefined): void {
  if (!isNonEmptyStr(raw)) deferNow("brief path invalid");
  const trimmed = pyStrip(raw);
  if (trimmed.includes("\0") || trimmed.startsWith("~")) deferNow("brief path needs Python");
  const target = isAbsolute(trimmed) ? trimmed : join(dirname(specPath), trimmed);
  const content = readUtf8File(target);
  if (strip(content) === "") deferNow("brief file is empty");
}

function validateRubric(raw: YamlValue | undefined): void {
  if (!(raw instanceof Map) || raw.size !== RUBRIC_KEYS.length) deferNow("rubric invalid");
  for (const key of RUBRIC_KEYS) {
    const val = raw.get(key);
    if (typeof val !== "number" || !Number.isInteger(val) || val < 0 || val > 2) {
      deferNow("rubric value invalid");
    }
  }
}

function validateWorkspace(raw: YamlValue | undefined): void {
  if (raw === undefined || raw === null) return;
  if (!(raw instanceof Map)) deferNow("workspace invalid");
  requireKnownKeys(raw, WORKSPACE_KEYS, "workspace");
  const strat = raw.get("strategy");
  if (typeof strat !== "string" || !STRATEGIES.includes(strat)) deferNow("workspace.strategy");
  for (const key of ["base", "worktree_path", "branch"] as const) {
    const val = raw.get(key);
    if (val !== undefined && val !== null && !isNonEmptyStr(val)) deferNow(`workspace.${key}`);
  }
  if (strat === "worktree" && !isNonEmptyStr(raw.get("base"))) deferNow("workspace.base");
  if (strat === "existing_worktree" && !isNonEmptyStr(raw.get("worktree_path"))) {
    deferNow("workspace.worktree_path");
  }
  const children = raw.get("children");
  if (
    children !== undefined &&
    children !== null &&
    children !== "shared" &&
    children !== "worktree"
  ) {
    deferNow("workspace.children");
  }
}

function validateCaps(raw: YamlValue | undefined): void {
  if (raw === undefined || raw === null) return;
  if (!(raw instanceof Map)) deferNow("caps invalid");
  requireKnownKeys(raw, CAPS_KEYS, "caps");
  const maxEsc = raw.get("max_escalations");
  if (maxEsc !== undefined && maxEsc !== null && (!isNonNegInt(maxEsc) || maxEsc > 3)) {
    deferNow("caps.max_escalations");
  }
  const maxChildren = raw.get("max_children_per_pool");
  if (maxChildren !== undefined && maxChildren !== null && !isNonNegInt(maxChildren)) {
    deferNow("caps.max_children_per_pool");
  }
  const budget = raw.get("budget");
  if (budget === undefined || budget === null) return;
  if (!(budget instanceof Map) || budget.size === 0) deferNow("caps.budget");
  budget.forEach((value, key) => {
    if (!isNonEmptyStr(key) || !isNonNegInt(value)) deferNow("caps.budget entry");
  });
}

function isPrintableToken(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

function validateAvailable(raw: YamlValue | undefined): void {
  let entries: string[];
  if (Array.isArray(raw)) {
    for (const item of raw) if (typeof item !== "string") deferNow("available item needs Python");
    entries = (raw as string[]).map((item) => strip(item)).filter((item) => item !== "");
  } else if (typeof raw === "string") {
    entries = raw
      .split(",")
      .map((item) => strip(item))
      .filter((item) => item !== "");
  } else {
    return deferNow("available needs Python");
  }
  for (const entry of entries) {
    if (!isPrintableToken(entry)) deferNow("available entry needs Python");
  }
  if (entries.length === 0 || badPairs(entries).length > 0) deferNow("available entries invalid");
}

function validateLadder(raw: YamlValue | undefined): void {
  if (raw === undefined || raw === null || raw === "auto") return;
  if (!Array.isArray(raw) || raw.length === 0) deferNow("ladder invalid");
  for (const item of raw) {
    if (typeof item !== "string" || item.includes("/") || parseRung(item) === undefined) {
      deferNow("ladder entry invalid");
    }
  }
}

function validatePlanFields(spec: YamlMap, role: string): void {
  const plan = spec.get("plan");
  const multi = spec.has("multi_item") ? spec.get("multi_item") : false;
  if (typeof multi !== "boolean") deferNow("multi_item invalid");
  if ((plan !== undefined && plan !== null) || multi) {
    if (role !== "orchestrator" || !isNonEmptyStr(plan)) deferNow("plan invalid");
  }
}

function validateMetadata(spec: YamlMap): string {
  const version = spec.has("version") ? spec.get("version") : 1;
  if (version !== undefined && version !== null && version !== 1) deferNow("version invalid");
  const role = spec.get("role");
  if (typeof role !== "string" || !VALID_ROLES.includes(role) || role === "reviewer") {
    deferNow("role needs Python");
  }
  for (const key of ["title", "repo", "harness", "implementer"]) {
    const val = spec.get(key);
    if (val !== undefined && val !== null && !isNonEmptyStr(val)) deferNow(`${key} invalid`);
  }
  validatePlanFields(spec, role);
  const harness = spec.get("harness");
  return typeof harness === "string" ? pyStrip(harness) : "";
}

function checkAssetsReadable(assetsPath: string): void {
  const localCatalog = join(dirname(assetsPath), "catalog.local.yaml");
  let localCatalogStat: ReturnType<typeof lstatSync>;
  try {
    localCatalogStat = lstatSync(localCatalog, { throwIfNoEntry: false });
  } catch {
    deferNow("catalog.local.yaml unreadable");
  }
  if (localCatalogStat !== undefined) deferNow("catalog.local.yaml present");
  const loaded = loadAssets(assetsPath, (file) => {
    if (statSync(file, { throwIfNoEntry: false }) === undefined) return undefined;
    return readFileSync(file);
  });
  if (!loaded.ok) deferNow("assets unreadable");
}

export function readLaunchSpecForPrintBrief(specArg: string, env: DispatchEnv): LaunchSpecSummary {
  if (specArg.startsWith("~") || specArg.includes("\0") || specArg.endsWith("/")) {
    deferNow("spec path needs Python");
  }
  checkAssetsReadable(env.assetsPath);
  const specPath = resolve(env.cwd, specArg);
  const spec = parseSpecMap(specPath);
  requireKnownKeys(spec, LAUNCH_KEYS, "launch spec");
  const harness = validateMetadata(spec);
  if (spec.has("brief_inputs")) deferNow("brief compilation needs Python");
  validateBriefFile(specPath, spec.get("brief"));
  validateRubric(spec.get("rubric"));
  validateLadder(spec.get("ladder"));
  validateAvailable(spec.get("available"));
  validateWorkspace(spec.get("workspace"));
  validateCaps(spec.get("caps"));
  return { harness, compiled: false };
}
