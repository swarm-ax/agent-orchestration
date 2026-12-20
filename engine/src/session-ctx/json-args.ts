import { Buffer } from "node:buffer";

import {
  assertWellFormedNoNul,
  compareCodePoints,
  isPlainObject,
  SessionContextError,
} from "./context.ts";
import { canonicalJson, type ArgFieldSpec, type ArgValue, type CommandSchema } from "./schema.ts";

const MAX_JSON_ARGS_BYTES = 256 * 1024;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export class JsonArgsError extends SessionContextError {
  constructor(message: string) {
    super(message);
    this.name = "JsonArgsError";
  }
}

function assertValidFlag(flag: string, key: string): void {
  if (!flag.startsWith("--") || flag.length < 3 || flag.includes("=") || flag.includes("\0"))
    throw new JsonArgsError(`Invalid flag "${flag}" for field "${key}"`);
}

function assertEnum(value: unknown, spec: ArgFieldSpec, key: string): void {
  if (spec.enum === undefined) return;
  if (!spec.enum.includes(value as string | number | boolean))
    throw new JsonArgsError(`Field "${key}" value ${JSON.stringify(value)} is not in enum`);
}

function validateJsonValue(value: unknown, label: string): void {
  if (value === null || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new JsonArgsError(`${label} must be a finite number`);
    return;
  }
  if (typeof value === "string") {
    try {
      assertWellFormedNoNul(value, label);
    } catch (error) {
      throw new JsonArgsError(error instanceof Error ? error.message : String(error));
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) validateJsonValue(value[i], `${label}[${i}]`);
    return;
  }
  if (isPlainObject(value)) {
    for (const key of Object.getOwnPropertyNames(value)) {
      if (FORBIDDEN_KEYS.has(key)) throw new JsonArgsError(`Forbidden key "${key}" in ${label}`);
      validateJsonValue(value[key], `${label}.${key}`);
    }
    return;
  }
  throw new JsonArgsError(`Unsupported JSON value in ${label}`);
}

function parseStrictJsonObject(rawJson: string): Record<string, unknown> {
  try {
    assertWellFormedNoNul(rawJson, "json-args");
  } catch (error) {
    throw new JsonArgsError(error instanceof Error ? error.message : String(error));
  }
  if (Buffer.byteLength(rawJson, "utf8") > MAX_JSON_ARGS_BYTES)
    throw new JsonArgsError(`json-args exceeds ${MAX_JSON_ARGS_BYTES} bytes`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson, (key: string, value: unknown) => {
      if (FORBIDDEN_KEYS.has(key)) throw new JsonArgsError(`Forbidden key "${key}" in json-args`);
      return value;
    });
  } catch (error) {
    if (error instanceof JsonArgsError) throw error;
    throw new JsonArgsError(`Malformed JSON in json-args: ${String(error)}`);
  }
  if (!isPlainObject(parsed)) throw new JsonArgsError("json-args must be a JSON object");
  return parsed;
}

function validateFieldValue(key: string, value: unknown, spec: ArgFieldSpec): ArgValue {
  if (spec.type === "string") {
    const text = assertWellFormedNoNul(value, key);
    if (spec.allowDashPrefix === false && text.startsWith("-"))
      throw new JsonArgsError(`Dash-prefixed value not allowed for "${key}"`);
    assertEnum(text, spec, key);
    return text;
  }
  if (spec.type === "number" || spec.type === "integer") {
    if (typeof value !== "number" || !Number.isFinite(value))
      throw new JsonArgsError(`Field "${key}" must be a finite number`);
    if (spec.type === "integer" && !Number.isSafeInteger(value))
      throw new JsonArgsError(`Field "${key}" must be a safe integer`);
    const normalized = Object.is(value, -0) ? 0 : value;
    assertEnum(normalized, spec, key);
    return normalized;
  }
  if (spec.type === "boolean") {
    if (typeof value !== "boolean") throw new JsonArgsError(`Field "${key}" must be a boolean`);
    assertEnum(value, spec, key);
    return value;
  }
  if (spec.type === "string[]") {
    if (!Array.isArray(value))
      throw new JsonArgsError(`Field "${key}" must be an array of strings`);
    const items: string[] = [];
    for (let i = 0; i < value.length; i++) {
      const item = assertWellFormedNoNul(value[i], `${key}[${i}]`);
      if (spec.allowDashPrefix === false && item.startsWith("-"))
        throw new JsonArgsError(`Dash-prefixed value not allowed for "${key}[${i}]"`);
      assertEnum(item, spec, key);
      items.push(item);
    }
    return items;
  }
  validateJsonValue(value, key);
  return value as ArgValue;
}

export function parseJsonArgsObject(
  rawJson: string,
  schema: CommandSchema,
): Record<string, ArgValue> {
  const parsed = parseStrictJsonObject(rawJson);
  for (const key of Object.getOwnPropertyNames(parsed)) {
    if (FORBIDDEN_KEYS.has(key)) throw new JsonArgsError(`Forbidden key "${key}" in json-args`);
    if (!Object.hasOwn(schema.fields, key))
      throw new JsonArgsError(`Unknown argument "${key}" for command "${schema.name}"`);
  }
  const normalized: Record<string, ArgValue> = {};
  for (const key of Object.keys(schema.fields).sort(compareCodePoints)) {
    const spec = schema.fields[key];
    if (spec === undefined) continue;
    assertValidFlag(spec.flag, key);
    if (spec.falseFlag !== undefined) assertValidFlag(spec.falseFlag, key);
    if (!Object.hasOwn(parsed, key)) {
      if (spec.required === true)
        throw new JsonArgsError(`Missing required argument "${key}" for command "${schema.name}"`);
      continue;
    }
    try {
      normalized[key] = validateFieldValue(key, parsed[key], spec);
    } catch (error) {
      if (error instanceof JsonArgsError) throw error;
      throw new JsonArgsError(error instanceof Error ? error.message : String(error));
    }
  }
  return normalized;
}

function appendValueArg(argv: string[], flag: string, text: string): void {
  if (text.startsWith("-")) argv.push(`${flag}=${text}`);
  else argv.push(flag, text);
}

export function expandJsonArgs(rawJson: string, schema: CommandSchema): string[] {
  const parsed = parseJsonArgsObject(rawJson, schema);
  const argv: string[] = [];
  for (const key of Object.keys(parsed).sort(compareCodePoints)) {
    const spec = schema.fields[key];
    if (spec === undefined) continue;
    const value = parsed[key];
    if (spec.type === "boolean") {
      if (value === true) argv.push(spec.flag);
      else if (spec.falseFlag !== undefined) argv.push(spec.falseFlag);
      else
        throw new JsonArgsError(
          `Cannot represent false for flag "${spec.flag}" ("${key}") without falseFlag`,
        );
      continue;
    }
    if (spec.type === "string[]") {
      for (const item of value as readonly string[]) appendValueArg(argv, spec.flag, item);
      continue;
    }
    if (spec.type === "json") {
      appendValueArg(argv, spec.flag, canonicalJson(value));
      continue;
    }
    if (typeof value === "string" || typeof value === "number")
      appendValueArg(argv, spec.flag, String(value));
  }
  return argv;
}
