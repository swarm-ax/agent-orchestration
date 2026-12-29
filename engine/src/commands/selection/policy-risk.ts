import { relative } from "node:path";

import { pyRepr } from "../../core/entry.ts";
import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { AUTO_GLOBS } from "../review/risk-paths.ts";
import { parsePolicyJsonObject } from "./io.ts";
import { splitItems, type Field } from "./policy-fields.ts";
import { kindOf, realPath } from "./policy-links.ts";
import { deferNow } from "./types.ts";

const example = "example: High risk: db/migrations/**; source:<path>; class:<phrase>";
export const space = pythonRegex(String.raw`\s`);
const link = pythonRegex(String.raw`!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)`);
const sourcePathError = pythonRegex(String.raw`[\\*?\s]|^[/~]|(^|/)\.\.(/|$)`);
const nearMiss = pythonRegex(String.raw`^class:\s*auto[-_ ]*activat(?:e|ed|ing|ion)\Z`, "i");
const normalizedError =
  "glob cannot match normalized paths; write a normalized repo-relative glob without a leading !";
const negatedError = "negated character class; list the allowed characters instead";
const notCandidate = pythonRegex("[:,{}]");
const leadingDots = pythonRegex(String.raw`^(?:\./)+`);
const prefixError = "leading ./ is ambiguous";

// What Python's `re` warns about or reads as a class escape inside a character class.
const oddClass = pythonRegex(String.raw`[\\[]|--|&&|~~|\|\|`);

function sourceError(item: string, path: string, dir: string): string | undefined {
  if (path === "" || link.test(path))
    return `source: takes a plain repo-relative path: ${pyRepr(item)}`;
  if (sourcePathError.test(path)) return `invalid repo-relative path ${pyRepr(path)} in source:`;
  const target = realPath(`${dir}/${path}`);
  if (relative(realPath(dir), target).startsWith(".."))
    return `source path resolves outside repo: ${path}`;
  if (kindOf(target) !== "file") return `source file does not exist: ${path}`;
  return undefined;
}

function globError(item: string): string | undefined {
  const spelling = pyRepr(item);
  if (item.startsWith("/") || item.startsWith("~"))
    return `glob must be repo-relative: ${spelling}`;
  if (item.split("/").includes("..")) return `glob must not contain '..': ${spelling}`;
  if (item.includes("***")) return `invalid glob '***' in ${spelling}`;
  if (item.includes(":")) return `unknown prefix in ${spelling}`;
  if (item.split("[").length !== item.split("]").length || item.includes("[]"))
    return `invalid character class in glob ${spelling}`;
  return undefined;
}

/** Each closed `[...]` of a glob; one that holds a `/` is literal text and is searched again. */
function classes(glob: string): { inner: string; end: number }[] {
  const found: { inner: string; end: number }[] = [];
  for (let at = glob.indexOf("["); at >= 0; at = glob.indexOf("[", at + 1)) {
    const end = glob.indexOf("]", at + 1);
    if (end <= at + 1) continue;
    const inner = glob.slice(at + 1, end);
    found.push({ inner, end });
    if (!inner.includes("/")) at = end;
  }
  return found;
}

const negates = (inner: string): boolean => inner.startsWith("!") || inner.startsWith("^");
const negatedClass = (glob: string) => classes(glob).find(({ inner }) => negates(inner))?.inner;

/** Whether `_glob_re` compiles the glob: only a character class can be refused. */
export const globCompiles = (glob: string): boolean =>
  classes(glob).every(({ inner, end }) => {
    if (inner.includes("/")) return true;
    const members = Array.from(negates(inner) ? inner.slice(1) : inner);
    // The bracket that closes an empty class is its first member, so a later one may end it.
    if (oddClass.test(inner) || (members.length === 0 && glob.includes("]", end + 1)))
      deferNow("glob class needs Python re");
    for (let at = 0; at + 2 < members.length; at++) {
      if (members[at + 1] !== "-") continue;
      if ((members[at]?.codePointAt(0) ?? 0) > (members[at + 2]?.codePointAt(0) ?? 0)) return false;
      at += 2;
    }
    return members.length > 0;
  });

/** `_path_glob_error`. */
export function pathIssue(glob: string): string | undefined {
  if (negatedClass(glob) !== undefined) return negatedError;
  const normalized = glob.startsWith("./") ? glob.slice(2) : glob;
  if (
    !normalized ||
    glob.startsWith("!") ||
    glob.includes("//") ||
    normalized.split("/").includes(".")
  )
    return normalizedError;
  return undefined;
}

export type GlobReport = { issues: string[]; repairs: string[] };

/** `_path_glob_errors` and `_glob_repair_actions`, over every field that holds globs. */
export function globDiagnostics(fields: ReadonlyMap<string, string>, source: string): GlobReport {
  const items = (key: string) => splitItems(fields.get(key) ?? "");
  const lanes = parsePolicyJsonObject(fields.get("Retro lanes") ?? "{}");
  const risks = items("High risk").filter(
    (item) => !space.test(item) && !notCandidate.test(item) && !link.test(item),
  );
  const skips = items("Review-skip").filter((item) => item.includes("->"));
  const issues: string[] = [];
  const prefixes: string[] = [];
  const repairs: string[] = [];
  const check = (field: string, glob: string) => {
    const issue = pathIssue(glob);
    if (issue !== undefined) issues.push(`${field}: ${pyRepr(glob)}: ${issue}`);
    return issue;
  };
  for (const item of risks) {
    const issue = check("High risk", item);
    if (!item.startsWith("./")) continue;
    if (issue === undefined) prefixes.push(`High risk: ${pyRepr(item)}: ${prefixError}`);
    const normalized = item.replace(leadingDots, "");
    repairs.push(
      normalized
        ? `in ${source}, replace High risk ${pyRepr(item)} with ${pyRepr(normalized)}`
        : `in ${source}, remove High risk entry ${pyRepr(item)}`,
    );
  }
  for (const item of skips) check("Review-skip", strip(item.slice(item.indexOf("->") + 2)));
  for (const glob of Array.from(lanes?.keys() ?? []))
    if (glob !== "default") check("Retro lanes", glob);
  for (const item of items("Prod")) {
    const inner = negatedClass(item);
    if (inner === undefined) continue;
    prefixes.push(`Prod: ${pyRepr(item)}: ${negatedError}`);
    repairs.push(
      `in ${source}, replace ${pyRepr(`[${inner}]`)} in Prod ${pyRepr(item)}: list the allowed characters instead`,
    );
  }
  return { issues: [...issues, ...prefixes], repairs };
}

const freeText = "free-text format is not supported";
const auto = "class:auto-activating";

function riskItem(item: string, dir: string): [string, string, string | undefined] {
  if (item.startsWith("source:")) {
    const path = strip(item.slice(7));
    return ["source", path, sourceError(item, path, dir)];
  }
  if (item.startsWith("class:")) {
    const phrase = strip(item.slice(6));
    return ["class", phrase, phrase ? undefined : "empty phrase after 'class:'"];
  }
  if (item.includes("{") || item.includes("}"))
    return [
      "glob",
      item,
      `brace expansion unsupported in ${pyRepr(item)}; list each glob with ';'`,
    ];
  if (space.test(item) || item.includes(",") || link.test(item)) return ["glob", item, freeText];
  return ["glob", item, globError(item)];
}

export const globLines = (
  { issues, repairs }: GlobReport,
  capped: (items: string[]) => string[],
): string[] => [
  ...capped(issues.map((text) => "error: " + text)),
  ...capped(repairs).map((text) => "action: " + text),
];

/** `_parse_high_risk_field` reads the text as exactly one glob, spelled as written. */
export function singleGlob(glob: string): boolean {
  const items = splitItems(glob);
  const [kind, , error] = riskItem(glob, ".");
  return items.length === 1 && items[0] === glob && kind === "glob" && error === undefined;
}

type RiskField = Field & {
  warnings: string[];
  automatic: boolean;
};

export function policyRisk(value: string, dir: string, source: string, lanes: boolean): RiskField {
  const items = splitItems(value);
  const warnings: string[] = [];
  const errors: string[] = [];
  const parsed: [string, string][] = [];
  let free = false;
  for (const item of items) {
    const [kind, text, error] = riskItem(item, dir);
    if (nearMiss.test(item) && `${kind}:${text}` !== auto)
      warnings.push(`High risk: in ${source}, replace ${pyRepr(item)} with '${auto}'`);
    if (error === freeText) free = true;
    else if (error !== undefined) errors.push(`High risk: ${error} (${example})`);
    else parsed.push([kind, text]);
  }
  if (free) errors.push(`High risk: ${freeText} (${example})`);
  const accepted = free ? [] : parsed;
  for (const [kind, glob] of lanes ? accepted : [])
    if (kind === "glob" && !globCompiles(glob.startsWith("./") ? glob.slice(2) : glob))
      errors.push(`High risk: invalid glob ${pyRepr(glob)} (see references/repo-policy.md)`);
  return {
    warnings,
    errors,
    automatic: accepted.some(([kind, text]) => `${kind}:${text}` === auto),
    list: [
      accepted.map(([kind, text]) => (kind === "glob" ? text : `${kind}:${text}`)),
      accepted.map(([kind, text]) => `${kind}: ${text}`),
    ],
  };
}

export function automaticRiskGlobs(full: boolean): string[] {
  return full
    ? ["Automatic landing risk globs:", ...AUTO_GLOBS.map((glob) => "  " + glob)]
    : ["Automatic landing risk globs: rerun with --full"];
}
