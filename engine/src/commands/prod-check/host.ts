import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";

import type { YamlMap, YamlOptions } from "../../core/yaml.ts";
import { openAssets } from "../../host/assets.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { readPolicy } from "../selection/io.ts";
import { parseField, splitItems } from "../selection/policy-fields.ts";
import { pyJoin } from "../shared/paths.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";

export { checkoutPath, checkoutRefusal, rejectBlankPath } from "./checkout.ts";
export { targetMatches } from "./target-pattern.ts";

export type Scope = {
  cwd: string;
  assetsPath: string;
  env: Readonly<Record<string, string | undefined>>;
};

export const printable = pythonRegex(String.raw`^[\t\x20-\x7e]*\Z`);
const space = pythonRegex(String.raw`\s`);
const remote = pythonRegex(String.raw`^[A-Za-z0-9_][A-Za-z0-9_.-]*\Z`);
const skillVersion = pythonRegex(String.raw`^>=(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}\Z`);

export function patterns(raw: string): string[] {
  return splitItems(raw);
}

export function policyAt(repo: string): ReturnType<typeof readPolicy> {
  return readPolicy(
    repo,
    (key, value) => {
      if (key === "Skill-version") return skillVersion.test(value) ? [] : ["invalid Skill-version"];
      if (key === "Prod") {
        const values = patterns(value);
        return values.length > 0 && !values.some((item) => space.test(item))
          ? []
          : ["invalid Prod"];
      }
      if (key === "Prod-remote")
        return remote.test(value) && !value.includes("..") && !value.endsWith(".")
          ? []
          : ["invalid Prod-remote"];
      return parseField(key, value, repo).errors;
    },
    false,
  );
}

export type ProductionAssets = { map: YamlMap; text: string };

export function productionAssetsSnapshot(
  path: string,
  scope: Scope,
  hooks?: Pick<YamlOptions, "numberSlot" | "discarded">,
): ProductionAssets {
  if (isAbsent(path)) return { map: new Map(), text: "" };
  let text = "";
  const map = openAssets({ cwd: scope.cwd, assetsPath: path, env: scope.env }, true, true, {
    ...hooks,
    onText: (value) => {
      text = value;
    },
  }).raw;
  return { map, text };
}

export function workingDirectory(scope: Scope): string {
  return realpathSync.native(scope.cwd);
}

export function assetPath(cwd: string, rawPath: string): string {
  const raw = pyJoin(cwd, rawPath);
  const path = resolve(cwd, rawPath);
  if (rawPath.endsWith("/") || rawPath.endsWith("/.")) {
    if (isAbsent(raw) && isAbsent(path)) return path;
    return deferNow("prod-check assets path with a directory suffix needs Python");
  }
  if (!raw.split("/").includes("..")) return path;
  if (isAbsent(raw) && isAbsent(path)) return path;
  if (realpathSync.native(dirname(raw)) === realpathSync.native(dirname(path))) return path;
  return deferNow("prod-check assets parent traversal through a symlink needs Python");
}
