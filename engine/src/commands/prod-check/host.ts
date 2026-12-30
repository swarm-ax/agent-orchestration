import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";

import { strip, type YamlMap, type YamlOptions } from "../../core/yaml.ts";
import { openAssets } from "../../host/assets.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { pyNormpath } from "../landing/forge/state-files.ts";
import { readPolicy } from "../selection/io.ts";
import { parseField } from "../selection/policy-fields.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";

export type Scope = {
  cwd: string;
  assetsPath: string;
  env: Readonly<Record<string, string | undefined>>;
};

export const printable = pythonRegex(String.raw`^[\t\x20-\x7e]*\Z`);
const pattern = pythonRegex(String.raw`^[A-Za-z0-9_.?*/\\-]+\Z`);
const remote = pythonRegex(String.raw`^[A-Za-z0-9_][A-Za-z0-9_.-]*\Z`);
const skillVersion = pythonRegex(String.raw`^>=(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}\Z`);
const hostDots = pythonRegex(String.raw`\.+\Z`);

const directory = (path: string): boolean =>
  statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

function safePath(value: string, reason: string): string {
  if (
    !printable.test(value) ||
    value.startsWith("~") ||
    value.startsWith("//") ||
    value.split("/").includes("..")
  )
    deferNow(reason);
  return value;
}

export function patterns(raw: string): string[] {
  const values = raw
    .split(";")
    .map(strip)
    .filter((text) => text !== "");
  if (values.some((value) => !pattern.test(value))) deferNow("prod-check complex Prod pattern");
  return values;
}

export function policyAt(repo: string): ReturnType<typeof readPolicy> {
  return readPolicy(
    repo,
    (key, value) => {
      if (!printable.test(value)) return deferNow("prod-check non-ASCII policy field");
      if (key === "Skill-version") return skillVersion.test(value) ? [] : ["invalid Skill-version"];
      if (key === "Prod") return patterns(value).length > 0 ? [] : ["invalid Prod"];
      if (key === "Prod-remote")
        return remote.test(value) && !value.includes("..") && !value.endsWith(".")
          ? []
          : ["invalid Prod-remote"];
      return parseField(key, value, repo).errors;
    },
    false,
  );
}

export function targetMatches(name: string, raw: string): boolean {
  let target = pyNormpath(name.replaceAll("\\", "/"));
  let glob = pyNormpath(raw.replaceAll("\\", "/"));
  if (!glob.includes("/")) {
    if (target.includes("/")) return false;
    const host = (text: string) => text.replace(hostDots, "").toLowerCase();
    target = host(target);
    glob = host(glob);
  }
  // Python fnmatch matches slashes with '*' and '?', including in single-star path patterns.
  let cursor = 0;
  let star = -1;
  let retry = 0;
  for (let at = 0; at < target.length;) {
    if (glob[cursor] === "*") {
      star = cursor++;
      retry = at;
    } else if (glob[cursor] === "?" || glob[cursor] === target[at]) {
      cursor++;
      at++;
    } else if (star >= 0) {
      cursor = star + 1;
      at = ++retry;
    } else return false;
  }
  while (glob[cursor] === "*") cursor++;
  return cursor === glob.length;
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

export function checkoutPath(cwd: string, given: string): string {
  const path = resolve(cwd, safePath(given, "prod-check checkout path needs Python"));
  if (given === "" || !directory(path)) deferNow("prod-check checkout needs argparse");
  return path;
}

export function assetPath(cwd: string, rawPath: string): string {
  if (rawPath.endsWith("/") || rawPath.endsWith("/."))
    deferNow("prod-check assets path needs Python");
  return resolve(cwd, safePath(rawPath, "prod-check assets path needs Python"));
}
