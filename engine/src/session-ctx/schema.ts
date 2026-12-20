import {
  compareCodePoints,
  getContextFieldValue,
  isContextExpired,
  validateSessionContext,
  type AvailableEntry,
  type ContextFieldKey,
  type SessionContext,
} from "./context.ts";

export type ArgScalar = string | number | boolean;

export type JsonPrimitive = string | number | boolean | null;

export type JsonValue =
  | JsonPrimitive
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export type ArgValue = ArgScalar | readonly string[] | JsonValue;

export type ArgFieldType = "string" | "number" | "integer" | "boolean" | "string[]" | "json";

export type ArgFieldSpec = {
  readonly flag: string;
  readonly type: ArgFieldType;
  readonly required?: boolean;
  readonly enum?: readonly ArgScalar[];
  readonly default?: ArgValue;
  readonly falseFlag?: string;
  readonly allowDashPrefix?: boolean;
  readonly inheritFrom?: ContextFieldKey;
};

export type CommandSchema = {
  readonly name: string;
  readonly multiItem?: boolean;
  readonly fields: Readonly<Record<string, ArgFieldSpec>>;
};

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonValue);
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort(compareCodePoints)) {
      const entry = record[key];
      if (entry !== undefined) sorted[key] = sortJsonValue(entry);
    }
    return sorted;
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortJsonValue(value));
}

function formatFieldSummary(
  spec: ArgFieldSpec,
  multiItem: boolean,
  ctx: SessionContext | undefined,
  ctxExpired: boolean,
): Record<string, unknown> {
  const entry: Record<string, unknown> = {
    flag: spec.flag,
    type: spec.type,
  };
  if (spec.enum !== undefined) entry.enum = [...spec.enum];
  if (spec.default !== undefined) entry.default = spec.default;
  if (spec.falseFlag !== undefined) entry.falseFlag = spec.falseFlag;
  if (spec.inheritFrom !== undefined) {
    entry.from = spec.inheritFrom;
    if (ctx !== undefined && !ctxExpired) {
      const inherited: string | readonly AvailableEntry[] | undefined = getContextFieldValue(
        ctx,
        spec.inheritFrom,
      );
      if (inherited !== undefined) {
        if (multiItem && spec.inheritFrom === "activeItem") entry.ambiguous = true;
        else entry.value = inherited;
      }
    }
  }
  return entry;
}

export function formatCompactSchema(
  schema: CommandSchema,
  ctx?: SessionContext,
  nowMs?: number,
): string {
  const normalizedCtx = ctx === undefined ? undefined : validateSessionContext(ctx);
  const ctxExpired =
    normalizedCtx !== undefined && nowMs !== undefined && isContextExpired(normalizedCtx, nowMs);
  const multiItem = schema.multiItem === true;
  const required: Record<string, unknown> = {};
  const optional: Record<string, unknown> = {};
  for (const name of Object.keys(schema.fields).sort(compareCodePoints)) {
    const spec = schema.fields[name];
    if (spec === undefined) continue;
    const summary = formatFieldSummary(spec, multiItem, normalizedCtx, ctxExpired);
    if (spec.required === true) required[name] = summary;
    else optional[name] = summary;
  }
  const output: Record<string, unknown> = {
    cmd: schema.name,
    required,
    optional,
  };
  if (multiItem) output.multiItem = true;
  if (ctxExpired) output.ctxExpired = true;
  return canonicalJson(output);
}
