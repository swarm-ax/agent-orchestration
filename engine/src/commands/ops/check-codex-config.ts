import { isStandardTier } from "../../commands-dispatch/verdict-settings.ts";
import { strip, type YamlMap } from "../../core/yaml.ts";
import { providerQuirk, UNPROVEN } from "../../host/quirks.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { casefold } from "../../plan-catalog/states.ts";
import type { DefaultTier } from "./check-tier-report.ts";
import { readIfPresent } from "./files.ts";

const basic = String.raw`"(?:[^"\\\x00-\x08\x0a-\x1f\x7f]|\\["\\btnfr]|\\u[\da-fA-F]{4}|\\U[\da-fA-F]{8})*"`;
const literal = String.raw`'[^'\x00-\x08\x0a-\x1f\x7f]*'`;
const string = `(?:${basic}|${literal})`;
const key = `(?:[A-Za-z0-9_-]+|${string})`;
const keyPath = `${key}(?:[ \t]*\\.[ \t]*${key})*`;
const end = String.raw`[ \t]*(?:#[^\x00-\x08\x0a-\x1f\x7f]*)?\Z`;
const blank = pythonRegex("^" + end);
const header = pythonRegex(`^[ \t]*\\[[ \t]*(${keyPath})[ \t]*\\]${end}`);
const keys = pythonRegex(key, "g");
const integer = String.raw`[+-]?(?:0|[1-9](?:_?[0-9])*)`;
const scalar = `(?:${string}|true|false|${integer})`;
const assignment = pythonRegex(`^[ \t]*(${key})[ \t]*=[ \t]*(${scalar})${end}`);
const quoted = pythonRegex(`^${string}\\Z`);
const escape = pythonRegex(String.raw`\\(?:u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|(["\\btnfr]))`, "g");

function decode(token: string): string {
  if (token.startsWith("'")) return token.slice(1, -1);
  if (!token.startsWith('"')) return token;
  const named: Record<string, string> = {
    '"': '"',
    "\\": "\\",
    b: "\b",
    t: "\t",
    n: "\n",
    f: "\f",
    r: "\r",
  };
  return token
    .slice(1, -1)
    .replace(
      escape,
      (_match, short: string | undefined, long: string | undefined, name: string | undefined) => {
        if (name !== undefined) return named[name] ?? "";
        const point = Number.parseInt(short ?? long ?? "", 16);
        if (point >= 0xd800 && point <= 0xdfff) throw new RangeError("TOML Unicode surrogate");
        return String.fromCodePoint(point);
      },
    );
}

type Setting = { profile: string | undefined; tier: string };

/** Read scalar assignments in the root and named profile tables. Unmodeled TOML keeps check's
 * existing host-report fallback. Duplicate definitions and invalid escapes invalidate the file. */
function configuredCodexTier(raw: string): Setting | "unmodeled" | undefined {
  const tables = new Set<string>();
  const sections = new Set<string>();
  const values = new Map<string, string | null>();
  let section: string[] = [];
  try {
    for (const row of raw.replaceAll("\r\n", "\n").split("\n")) {
      if (blank.test(row)) continue;
      const table = header.exec(row)?.[1];
      if (table !== undefined) {
        section = (table.match(keys) ?? []).map(decode);
        const full = JSON.stringify(section);
        if (tables.has(full)) return undefined;
        tables.add(full);
        for (let count = 1; count <= section.length; count++) {
          const prefix = JSON.stringify(section.slice(0, count));
          if (values.has(prefix)) return undefined;
          sections.add(prefix);
        }
        continue;
      }
      const pair = assignment.exec(row);
      if (pair?.[1] === undefined || pair[2] === undefined) return "unmodeled";
      const full = JSON.stringify([...section, decode(pair[1])]);
      if (values.has(full) || sections.has(full)) return undefined;
      values.set(full, quoted.test(pair[2]) ? decode(pair[2]) : null);
    }
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    throw error;
  }
  return selectedTier(values, sections);
}

function selectedTier(
  values: Map<string, string | null>,
  sections: Set<string>,
): Setting | undefined {
  const profile = values.get('["profile"]');
  if (typeof profile === "string") {
    const selected = JSON.stringify(["profiles", profile, "service_tier"]);
    const tier = values.get(selected);
    if (values.has(selected)) {
      return typeof tier === "string" ? { profile, tier } : undefined;
    }
    if (sections.has(selected)) return undefined;
  }
  const tier = values.get('["service_tier"]');
  return typeof tier === "string" ? { profile: undefined, tier } : undefined;
}

const MAX = 1 << 20;
const tier = pythonRegex(String.raw`^\s*service_tier\s*=\s*"([^"]+)"\s*$`);

export function codexDefault(
  path: string,
  provider: string,
  pool: YamlMap | undefined,
  catalog: YamlMap,
): DefaultTier | undefined | null {
  const found = readIfPresent(path, MAX);
  if (found === undefined) return undefined;
  const setting = configuredCodexTier(found);
  if (setting === undefined) return undefined;
  const configured = providerQuirk(
    catalog,
    pool,
    provider,
    provider,
    "standard_service_tiers",
    "codex",
  );
  if (configured === UNPROVEN) return null;
  if (setting === "unmodeled") {
    const standard = found
      .split("\n")
      .filter((row) => row.includes("service_tier") || row.includes("\\u"))
      .every((row) => {
        const match = tier.exec(row);
        return match?.[1] !== undefined && isStandardTier(match[1], configured);
      });
    return standard ? undefined : null;
  }
  const value = casefold(strip(setting.tier));
  const names = Array.isArray(configured) ? configured : ["default", "standard", "auto"];
  return value === "" || names.some((name) => typeof name === "string" && casefold(name) === value)
    ? undefined
    : { provider, path, ...setting };
}
