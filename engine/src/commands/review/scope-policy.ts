import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";

import { pyRepr } from "../../core/policy-text.ts";
import { readRegularFile } from "../../regular-file.ts";
import { skillFile } from "../../skill-dir.ts";
import { shellQuote } from "../../supervision/text.ts";
import { DupKeyError, JsonDecodeError } from "../landing/forge/errors.ts";
import { isDict, pyJsonLoads, type PyObject } from "../landing/forge/py-json.ts";
import { skillVersion } from "../ops/usage-store.ts";
import { NESTED, older, PROCESS_MAPS, selectedPolicy, version } from "./round-policy.ts";

function object(text: string, unique = false): PyObject | undefined {
  try {
    const value = pyJsonLoads(text, unique, true);
    return isDict(value) ? value : undefined;
  } catch (error) {
    if (error instanceof JsonDecodeError || error instanceof DupKeyError) return undefined;
    throw error;
  }
}

function unknownKeys(value: PyObject, allowed: string, prefix: string[] = []): string[][] {
  const known = allowed.split(" ");
  return [...value.keys()].filter((key) => !known.includes(key)).map((key) => [...prefix, key]);
}

function nestedKeys(field: string, option: string, value: PyObject): string[][] {
  const allowed = NESTED[`${field}.${option}`];
  if (allowed !== undefined) return unknownKeys(value, allowed, [option]);
  if (field !== "Review-options" || option !== "by_harness") return [];
  return [...value].flatMap(([harness, options]) =>
    isDict(options) ? unknownKeys(options, "cross_family_high_risk", [option, harness]) : [],
  );
}

/** Python sorts paths as tuples of Unicode code points. */
function comparePath(left: string[], right: string[]): number {
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    const a = Array.from(left[index] ?? "", (char) => char.codePointAt(0) ?? 0);
    const b = Array.from(right[index] ?? "", (char) => char.codePointAt(0) ?? 0);
    const diff = a.findIndex((point, at) => point !== b[at]);
    if (diff >= b.length) return 1;
    if (diff >= 0) return (a[diff] ?? 0) - (b[diff] ?? 0);
    if (a.length !== b.length) return a.length - b.length;
  }
  return left.length - right.length;
}

function fieldWarnings(field: string, raw: string): string[] {
  if (!Object.hasOwn(PROCESS_MAPS, field)) return [];
  const value = object(raw, field === "Retro");
  if (value === undefined) return [];
  const paths = unknownKeys(value, PROCESS_MAPS[field] ?? "");
  value.forEach((item, option) => {
    if (isDict(item)) paths.push(...nestedKeys(field, option, item));
  });
  return paths.sort(comparePath).map((path) => `${field}.${path.join(".")}`);
}

function realpathOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function installedBySkills(path: string): boolean {
  try {
    const entries = object(readRegularFile(path, "utf8"))?.get("skills");
    return isDict(entries) && isDict(entries.get("agent-orchestration"));
  } catch {
    return false;
  }
}

function updateInstruction(dir: string, env: NodeJS.ProcessEnv, home: string): string {
  const repo = realpathOrSelf(dir);
  const localSkill = realpathOrSelf(join(repo, ".agents/skills/agent-orchestration"));
  const skill = dirname(realpathOrSelf(skillFile("SKILL.md", env)));
  const project = join(repo, "skills-lock.json");
  const global = join(home, ".agents/.skill-lock.json");
  const candidates = localSkill === skill ? [project, global] : [global, project];
  const lock = candidates.find(installedBySkills);
  if (lock === global) return "run npx skills update agent-orchestration -g";
  if (lock === project)
    return `run cd ${shellQuote(repo)} && npx skills update agent-orchestration -p`;
  return "update agent-orchestration using the original installation method";
}

/** The non-gating compatibility diagnostics printed before scope routes or reads Git. */
export function scopeWarnings(root: string, env: NodeJS.ProcessEnv, home: string): string {
  const [dir, policy] = selectedPolicy(root, false, env);
  const unknown = [...policy.fields].flatMap(([field, raw]) => fieldWarnings(field, raw));
  const declared = policy.fields.get("Skill-version");
  const minimum = declared?.startsWith(">=") === true ? version(declared.slice(2)) : undefined;
  const installed = minimum === undefined ? undefined : skillVersion(env);
  const current = installed === undefined ? undefined : version(installed);
  const outdated =
    minimum !== undefined &&
    !policy.invalidFields.has("Skill-version") &&
    (current === undefined || older(current, minimum));
  if (unknown.length === 0 && !outdated) return "";
  const update = updateInstruction(dir, env, home);
  const prefix = `warning: ${policy.source ?? "AGENTS.md"}`;
  const lines = unknown.map(
    (key) => `${prefix}: unknown policy key ${pyRepr(key)} ignored; ${update}\n`,
  );
  if (outdated)
    lines.push(
      `${prefix} requires Skill-version: ${declared} (installed: ${installed}); ${update}\n`,
    );
  return lines.join("");
}
