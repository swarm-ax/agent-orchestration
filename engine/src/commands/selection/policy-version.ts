import { dirname, join } from "node:path";

import { pyRepr, type Policy } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { readRegularFile, realpathSync } from "../../regular-file.ts";
import { shellQuote } from "../../supervision/text.ts";
import { skillVersion } from "../ops/usage-store.ts";
import { NESTED, older, PROCESS_MAPS, repairMinimum, version } from "../review/round-policy.ts";
import { skillFile } from "./io.ts";
import type { Field } from "./policy-fields.ts";
import { deferNow, modelledText } from "./types.ts";

export type UnknownKeys = string[][];

const plainName = pythonRegex(String.raw`\A[ -~]*\Z`);

const isMap = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function dropUnknown(
  field: string,
  values: Record<string, unknown>,
  unknown: UnknownKeys,
): Record<string, unknown> {
  const dropped: string[][] = [];
  const keep = (map: Record<string, unknown>, known: string, prefix: readonly string[]) =>
    Object.fromEntries(
      Object.entries(map).filter(([name]) => {
        const found = known.split(" ").includes(name);
        if (!found) dropped.push([...prefix, name]);
        return found;
      }),
    );
  const kept = keep(values, PROCESS_MAPS[field] ?? "", []);
  for (const [option, value] of Object.entries(kept)) {
    if (!isMap(value)) continue;
    const nested = NESTED[`${field}.${option}`];
    if (nested !== undefined) kept[option] = keep(value, nested, [option]);
    else if (field === "Review-options" && option === "by_harness") {
      const entries: [string, unknown][] = [];
      for (const [name, options] of Object.entries(value)) {
        if (!isMap(options)) {
          entries.push([name, options]);
          continue;
        }
        const inner = keep(options, "cross_family_high_risk", [option, name]);
        if (Object.keys(inner).length > 0 || Object.keys(options).length === 0)
          entries.push([name, inner]);
      }
      kept[option] = Object.fromEntries(entries);
    }
  }
  const prefixes = kept.state_prefixes;
  if (field === "Board" && isMap(prefixes) && Object.keys(prefixes).length === 0)
    delete kept.state_prefixes;
  if (dropped.some((path) => path.some((name) => !plainName.test(name))))
    deferNow("unknown policy option");
  const order = (path: readonly string[]) => path.join("\0");
  for (const path of dropped.toSorted((a, b) => (order(a) < order(b) ? -1 : 1)))
    unknown.push([field, ...path]);
  return kept;
}

const minimum = (declared: string | undefined): readonly string[] | undefined =>
  declared?.startsWith(">=") === true ? version(declared.slice(2)) : undefined;

export function skillVersionField(policy: Policy): Field {
  const valid = minimum(policy.fields.get("Skill-version")) !== undefined;
  return { errors: valid ? [] : [repairMinimum(policy)] };
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function locksSkill(path: string): boolean {
  let bytes: Uint8Array;
  try {
    bytes = readRegularFile(path);
  } catch {
    return false;
  }
  let data: unknown;
  try {
    data = JSON.parse(utf8.decode(bytes));
  } catch {
    return deferNow("skill lock needs Python");
  }
  const skills = isMap(data) ? data.skills : undefined;
  return isMap(skills) && isMap(skills["agent-orchestration"]);
}

const resolved = (path: string): string | undefined => {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
};

function updateInstruction(dir: string, home: string): string {
  const repo = realpathSync(dir);
  modelledText(repo);
  const global: [string, string] = [join(home, ".agents/.skill-lock.json"), "-g"];
  const project: [string, string] = [join(repo, "skills-lock.json"), "-p"];
  const own = resolved(join(repo, ".agents/skills/agent-orchestration"));
  const local = own !== undefined && own === resolved(dirname(skillFile("SKILL.md")));
  for (const [lock, flag] of local ? [project, global] : [global, project]) {
    if (!locksSkill(lock)) continue;
    const command = `npx skills update agent-orchestration ${flag}`;
    return `run ${flag === "-p" ? `cd ${shellQuote(repo)} && ${command}` : command}`;
  }
  return "update agent-orchestration using the original installation method";
}

export function compatibilityWarnings(
  dir: string,
  policy: Policy,
  unknown: UnknownKeys,
  home: string | undefined,
): string[] {
  const declared = policy.fields.get("Skill-version");
  const required = minimum(declared);
  const installed = required === undefined ? undefined : skillVersion();
  const current = installed === undefined ? undefined : version(installed);
  const outdated = required !== undefined && (current === undefined || older(current, required));
  if (unknown.length === 0 && !outdated) return [];
  if (home?.startsWith("/") !== true || home.split("/").includes(".."))
    return deferNow("home directory needs Python");
  const update = updateInstruction(dir, home);
  const source = policy.source ?? "AGENTS.md";
  const lines = unknown.map(
    (path) => `warning: ${source}: unknown policy key ${pyRepr(path.join("."))} ignored; ${update}`,
  );
  if (outdated && !policy.invalidFields.has("Skill-version"))
    lines.push(
      `warning: ${source} requires Skill-version: ${declared} (installed: ${installed}); ${update}`,
    );
  return lines;
}
