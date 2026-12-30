import { relative } from "node:path";

import { pyRepr } from "../../core/entry.ts";
import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { AUTO_GLOBS } from "../review/risk-paths.ts";
import { splitItems, type Field } from "./policy-fields.ts";
import { kindOf, realPath } from "./policy-links.ts";
import { deferNow } from "./types.ts";

const example = "example: High risk: db/migrations/**; source:<path>; class:<phrase>";
const space = pythonRegex(String.raw`\s`);
const link = pythonRegex(String.raw`!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)`);
const sourcePathError = pythonRegex(String.raw`[\\*?\s]|^[/~]|(^|/)\.\.(/|$)`);
const nearMiss = pythonRegex(String.raw`^class:\s*auto[-_ ]*activat(?:e|ed|ing|ion)\Z`, "i");
const normalizedError =
  "glob cannot match normalized paths; write a normalized repo-relative glob without a leading !";
const negatedError = "negated character class; list the allowed characters instead";
const notCandidate = pythonRegex("[:,{}]");
const leadingDots = pythonRegex(String.raw`^(?:\./)+`);
const prefixError = "leading ./ is ambiguous";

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

function pathIssue(glob: string): string | undefined {
  for (let at = glob.indexOf("["); at >= 0; at = glob.indexOf("[", at + 1)) {
    const end = glob.indexOf("]", at + 1);
    if (end <= at + 1) continue;
    if (glob[at + 1] === "!" || glob[at + 1] === "^") return negatedError;
    if (!glob.slice(at + 1, end).includes("/")) at = end;
  }
  const normalized = glob.startsWith("./") ? glob.slice(2) : glob;
  if (
    !normalized ||
    glob.startsWith("!") ||
    glob.includes("//") ||
    normalized.split("/").includes(".")
  )
    return normalizedError;
  return glob.startsWith("./") ? prefixError : undefined;
}

function globDiagnostics(items: string[], source: string) {
  const issues: string[] = [];
  const prefixes: string[] = [];
  const repairs: string[] = [];
  for (const item of items) {
    if (space.test(item) || notCandidate.test(item) || link.test(item)) continue;
    const issue = pathIssue(item);
    if (issue !== undefined)
      (issue === prefixError ? prefixes : issues).push(`High risk: ${pyRepr(item)}: ${issue}`);
    if (!item.startsWith("./")) continue;
    const normalized = item.replace(leadingDots, "");
    repairs.push(
      normalized
        ? `in ${source}, replace High risk ${pyRepr(item)} with ${pyRepr(normalized)}`
        : `in ${source}, remove High risk entry ${pyRepr(item)}`,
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

export type RiskField = Field & {
  issues: string[];
  repairs: string[];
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
  if (lanes && accepted.some(([kind, glob]) => kind === "glob" && glob.includes("[")))
    deferNow("High risk glob compilation for Retro lanes");
  return {
    ...globDiagnostics(items, source),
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
