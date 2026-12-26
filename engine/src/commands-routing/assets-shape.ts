// The closed assets.yaml shape, with no ledger, that `select` ranks without Python.
import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { readBounded } from "../commands/ops/files.ts";
import { parseYaml, strip, type YamlMap, type YamlValue } from "../core/yaml.ts";
import { openPolicy } from "../host/policy.ts";
import { pythonRegex } from "../parity/regex.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

const unsupported = pythonRegex(String.raw`[^\n -~]|[\\&*!|>%?]|^---`, "m");
const keyToken = pythonRegex(String.raw`(?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]+["']?:(?=[ \n{\[]|$)`);
const comment = pythonRegex(String.raw`(?:^|\s)#`);
const decimal = pythonRegex(String.raw`\b(version|T[1-4])["']?\s*:[^,}\n]*\.`);
const poolId = pythonRegex(String.raw`^[A-Za-z][A-Za-z0-9_-]*\Z`);
const instant = pythonRegex(String.raw`^20\d\d-[01]\d-[0-3]\dT[0-2]\d:[0-5]\d:[0-5]\d\+00:00\Z`);

const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max", "ultra"];

type Check = (value: YamlValue) => boolean;

const oneOf =
  (...choices: YamlValue[]): Check =>
  (value) =>
    choices.includes(value);
const text: Check = (value) => typeof value === "string" && strip(value) !== "";
const stamp: Check = (value) => typeof value === "string" && instant.test(value);
const listOf =
  (item: Check): Check =>
  (value) =>
    Array.isArray(value) && value.length > 0 && value.every(item);
const mapOf =
  (item: Check): Check =>
  (value) =>
    value instanceof Map && [...value.values()].every(item);

function shaped(spec: ReadonlyMap<string, Check>, required: readonly string[] = []): Check {
  return (value) => {
    if (!(value instanceof Map) || required.some((key) => !value.has(key))) return false;
    return [...value].every(([key, item]) => spec.get(key)?.(item) === true);
  };
}

const status = oneOf("ok", "low", "exhausted");
const policy = oneOf("ending", "spend-first", "normal", "preserve", "avoid");
const floor: Check = (v) => Number.isInteger(v) && Number(v) >= 0 && Number(v) <= 2147483647;

const group = shaped(
  new Map([
    ["name", text],
    ["models", listOf(text)],
    ["policy", policy],
    ["status", status],
    ["exhausted_until", stamp],
    ["exhausted_models", mapOf(stamp)],
  ]),
  ["name", "models"],
);
const effortList: Check = (v) =>
  listOf(oneOf(...EFFORTS))(v) && (v as YamlValue[]).every((e, i, all) => all.indexOf(e) === i);
const modelEfforts: Check = (v) =>
  v instanceof Map && [...v].every(([mid, list]) => strip(mid) !== "" && effortList(list));
const provider = shaped(
  new Map([
    ["id", (value: YamlValue) => typeof value === "string" && poolId.test(value)],
    ["status", status],
    ["policy", policy],
    ["pay_per_use", oneOf(true, false)],
    ["efforts", effortList],
    ["model_efforts", modelEfforts],
    ["exhausted_until", stamp],
    ["groups", listOf(group)],
  ]),
  ["id", "status"],
);
const avoidList: Check = (value) => Array.isArray(value) && value.every(text);
const ASSETS = shaped(
  new Map([
    ["version", oneOf(1)],
    ["updated", text],
    ["providers", listOf(provider)],
    [
      "preferences",
      shaped(
        new Map([
          ["tier_floors", shaped(new Map(["T1", "T2", "T3", "T4"].map((tier) => [tier, floor])))],
          ["below_tier", oneOf("stage", "wait", "proceed")],
          ["pay_per_use", oneOf("never", "ask")],
          ["models", shaped(new Map([["avoid", avoidList]]))],
          ["selection", shaped(new Map([["calibration", oneOf("off", "advisory", "auto", "on")]]))],
        ]),
      ),
    ],
  ]),
);

function entries(value: YamlValue): number {
  const own = value instanceof Map ? value.size : 0;
  const items = value instanceof Map ? [...value.values()] : Array.isArray(value) ? value : [];
  return items.reduce<number>((sum, item) => sum + entries(item), own);
}

/** Whether assets.yaml exists in any form; only a clean ENOENT proves it does not. */
export function assetsPresent(env: RoutingEnv): boolean {
  try {
    return lstatSync(resolve(env.cwd, env.assetsPath), { throwIfNoEntry: false }) !== undefined;
  } catch {
    return true;
  }
}

export function requireReadablePolicy(root: string): void {
  for (const name of [".agents/orchestration.md", "AGENTS.md"]) {
    const path = join(root, name);
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined) continue;
    if (statSync(path, { throwIfNoEntry: false })?.isFile() !== true)
      deferNow("repo policy is not a file");
    new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
  }
}

/** The active ledger or any file of its history: Python reads them all. */
export const hasLedger = (dir: string): boolean =>
  readdirSync(dir).some((name) => name.startsWith("ledger"));

/** The bytes of a regular file as latin1; a FIFO or device is never opened, so nothing blocks. */
function regularText(path: string): string {
  const info = statSync(path);
  if (!info.isFile()) deferNow("assets is not a regular file");
  const read = readBounded(path, info.size);
  if (typeof read === "string" || read.length !== info.size) deferNow("assets cannot be read");
  return read.toString("latin1");
}

/** assets.yaml in the closed shape; with no ledger beside it unless the caller reads that. */
export function plainAssets(env: RoutingEnv, readsLedger = false): YamlMap {
  const given = env.assetsPath;
  if (given.endsWith("/") || given.split("/").includes("..")) deferNow("assets path form");
  if (!readsLedger && hasLedger(dirname(resolve(env.cwd, given))))
    deferNow("ledger history needs Python");
  // A `..` after a symlink makes the textual cwd name another directory than Python's.
  if (env.cwd.split("/").includes("..")) deferNow("working directory form");
  const source = regularText(resolve(env.cwd, given));
  if (unsupported.test(source) || decimal.test(source)) deferNow("assets text form");
  const assets = parseYaml(source);
  if (!(assets instanceof Map) || !ASSETS(assets)) deferNow("assets shape");
  // The reader keeps the last of a repeated key and Python may not: every key must have survived.
  const code = source.split("\n").map((line) => line.split(comment)[0] ?? "");
  if (code.join("\n").split(keyToken).length - 1 !== entries(assets)) deferNow("assets key form");
  return assets;
}

/** `plainAssets` for a ranking, which also reads the checkout's policy. */
export function rankingAssets(env: RoutingEnv, readsLedger = false): YamlMap {
  if (env.repoRoot === "") deferNow("checkout root");
  requireReadablePolicy(env.repoRoot);
  return plainAssets(env, readsLedger);
}

/** Python reads the policy of the working directory's checkout even under `--repo-dir`: one it
 * cannot read stops it, and a `Board` block changes what the plans say. */
export function requirePlainPolicy(root: string): void {
  let board: boolean;
  try {
    requireReadablePolicy(root);
    board = openPolicy(root).fields.has("Board");
  } catch {
    return deferNow("repository policy cannot be read");
  }
  if (board) deferNow("repository policy overrides Board options");
}
