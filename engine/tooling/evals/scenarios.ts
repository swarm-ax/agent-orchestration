import { readFileSync } from "node:fs";

import { record } from "../../src/contracts.ts";

export interface Matcher {
  command: string;
  flags?: string[];
  args?: string[];
  args_any?: string[];
  min_args?: number;
}

export interface Scenario {
  id: string;
  split: "dev" | "held-out";
  prompt: string;
  ran: Matcher[];
  any?: Matcher[];
  never?: Matcher[];
  state?: { file: string; contains?: string; absent?: string }[];
  max_calls: number;
}

const defaultPath = new URL("../../../evals/scenarios.json", import.meta.url);

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

const flagChars = "abcdefghijklmnopqrstuvwxyz0123456789-_";
const isFlag = (flag: string): boolean => {
  const body = (flag.split("=")[0] ?? "").slice(2);
  return (
    flag.startsWith("--") &&
    body !== "" &&
    !body.startsWith("-") &&
    body.split("").every((char) => flagChars.includes(char))
  );
};

function matcher(value: unknown, where: string): Matcher {
  if (!record(value) || typeof value.command !== "string" || value.command === "")
    throw new Error(`${where}: pass a command`);
  if (value.flags !== undefined && !(strings(value.flags) && value.flags.every(isFlag)))
    throw new Error(`${where}: flags must be --name or --name=value`);
  if (value.args !== undefined && !strings(value.args))
    throw new Error(`${where}: args must be strings`);
  if (value.min_args !== undefined && !Number.isSafeInteger(value.min_args))
    throw new Error(`${where}: min_args must be an integer`);
  if (value.args_any !== undefined && !(strings(value.args_any) && value.args_any.length > 0))
    throw new Error(`${where}: args_any must be a non-empty list of strings`);
  return value as unknown as Matcher;
}

function stateCheck(value: unknown, where: string): void {
  if (!record(value) || typeof value.file !== "string" || value.file === "")
    throw new Error(`${where}: state entries need a file`);
  for (const key of ["contains", "absent"])
    if (value[key] !== undefined && typeof value[key] !== "string")
      throw new Error(`${where}: state ${key} must be a string`);
}

function lists(value: Record<string, unknown>, where: string): void {
  for (const key of ["any", "never"] as const) {
    const list = value[key];
    if (list === undefined) continue;
    if (!Array.isArray(list)) throw new Error(`${where}: ${key} must be an array`);
    if (key === "any" && list.length === 0) throw new Error(`${where}: any needs an option`);
    for (const item of list) matcher(item, `${where} ${key}`);
  }
  for (const check of Array.isArray(value.state) ? value.state : []) stateCheck(check, where);
  if (value.state !== undefined && !Array.isArray(value.state))
    throw new Error(`${where}: state must be an array`);
}

function scenario(value: unknown, index: number): Scenario {
  if (!record(value) || typeof value.id !== "string" || value.id === "")
    throw new Error(`scenario ${index}: pass an id`);
  const where = `scenario ${value.id}`;
  if (value.split !== "dev" && value.split !== "held-out")
    throw new Error(`${where}: split must be dev or held-out`);
  if (typeof value.prompt !== "string" || value.prompt === "")
    throw new Error(`${where}: pass a prompt`);
  if (!Array.isArray(value.ran) || value.ran.length === 0)
    throw new Error(`${where}: ran needs at least one command`);
  if (!Number.isSafeInteger(value.max_calls) || (value.max_calls as number) < 1)
    throw new Error(`${where}: max_calls must be a positive integer`);
  for (const item of value.ran) matcher(item, `${where} ran`);
  if ((value.max_calls as number) < value.ran.length)
    throw new Error(`${where}: max_calls is below the ${value.ran.length} required steps`);
  lists(value, where);
  return value as unknown as Scenario;
}

export function loadScenarios(path: URL | string = defaultPath): Scenario[] {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(parsed)) throw new Error("action: scenarios.json must hold an array");
  const found = parsed.map(scenario);
  const ids = new Set(found.map((item) => item.id));
  if (ids.size !== found.length) throw new Error("action: scenario ids must be unique");
  return found;
}
