export type ContextFieldKey =
  | "sessionId"
  | "repoDir"
  | "repo"
  | "planPath"
  | "ownerThread"
  | "harness"
  | "activeItem"
  | "available";

export type AvailableEntry = {
  readonly provider: string;
  readonly model: string;
  readonly efforts?: readonly string[];
};

export type SessionContext = {
  readonly sessionId: string;
  readonly repoDir: string;
  readonly repo?: string;
  readonly planPath?: string;
  readonly ownerThread?: string;
  readonly harness?: string;
  readonly activeItem?: string;
  readonly available: readonly AvailableEntry[];
  readonly updatedAtMs: number;
  readonly expiresAtMs: number;
};

export type CommandContextField = {
  readonly inheritFrom?: ContextFieldKey;
  readonly default?: unknown;
};

export type CommandContextSpec = {
  readonly name: string;
  readonly multiItem?: boolean;
  readonly fields: Readonly<Record<string, CommandContextField>>;
};

export class SessionContextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionContextError";
  }
}

const CONTEXT_KEYS = new Set([
  "sessionId",
  "repoDir",
  "repo",
  "planPath",
  "ownerThread",
  "harness",
  "activeItem",
  "available",
  "updatedAtMs",
  "expiresAtMs",
]);

const AVAILABLE_KEYS = new Set(["provider", "model", "efforts"]);

const OPTIONAL_TEXT_KEYS = ["repo", "ownerThread", "harness", "activeItem"] as const;

export function compareCodePoints(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function assertWellFormedNoNul(value: unknown, label: string): string {
  if (typeof value !== "string") throw new SessionContextError(`${label} must be a string`);
  if (value.includes("\0")) throw new SessionContextError(`${label} must not contain NUL bytes`);
  if (!value.isWellFormed()) throw new SessionContextError(`${label} must be well-formed Unicode`);
  return value;
}

export function assertNonEmptyText(value: unknown, label: string): string {
  const text = assertWellFormedNoNul(value, label).trim();
  if (text.length === 0) throw new SessionContextError(`${label} must be a non-empty string`);
  return text;
}

export function assertAbsolutePosixPath(value: unknown, label: string): string {
  const text = assertWellFormedNoNul(value, label);
  if (text.length === 0 || !text.startsWith("/"))
    throw new SessionContextError(`${label} must be an absolute POSIX path`);
  return text;
}

export function assertSafeTimestampMs(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new SessionContextError(`${label} must be a non-negative safe integer`);
  return value;
}

function assertAllowedKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  for (const key of Object.getOwnPropertyNames(record)) {
    if (!allowed.has(key)) throw new SessionContextError(`Unknown ${label} key: ${key}`);
  }
}

function normalizeEfforts(raw: unknown, label: string): readonly string[] {
  if (!Array.isArray(raw)) throw new SessionContextError(`${label} must be an array`);
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const effort = assertNonEmptyText(raw[i], `${label}[${i}]`);
    if (seen.has(effort)) throw new SessionContextError(`Duplicate effort "${effort}" in ${label}`);
    seen.add(effort);
    out.push(effort);
  }
  return out;
}

function normalizeAvailable(raw: unknown): readonly AvailableEntry[] {
  if (!Array.isArray(raw)) throw new SessionContextError("available must be an array");
  const seen = new Set<string>();
  const entries: AvailableEntry[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item: unknown = raw[i];
    if (!isPlainObject(item))
      throw new SessionContextError(`available[${i}] must be a plain object`);
    assertAllowedKeys(item, AVAILABLE_KEYS, `available[${i}]`);
    const provider = assertNonEmptyText(item.provider, `available[${i}].provider`);
    const model = assertNonEmptyText(item.model, `available[${i}].model`);
    const pairKey = `${provider}\0${model}`;
    if (seen.has(pairKey))
      throw new SessionContextError(`Duplicate available entry for ${provider}/${model}`);
    seen.add(pairKey);
    if (Object.hasOwn(item, "efforts")) {
      const efforts = normalizeEfforts(item.efforts, `available[${i}].efforts`);
      entries.push({ provider, model, efforts });
    } else {
      entries.push({ provider, model });
    }
  }
  entries.sort(
    (left, right) =>
      compareCodePoints(left.provider, right.provider) ||
      compareCodePoints(left.model, right.model),
  );
  return entries;
}

export function validateSessionContext(raw: unknown): SessionContext {
  if (!isPlainObject(raw)) throw new SessionContextError("SessionContext must be a plain object");
  assertAllowedKeys(raw, CONTEXT_KEYS, "SessionContext");
  const sessionId = assertNonEmptyText(raw.sessionId, "sessionId");
  const repoDir = assertAbsolutePosixPath(raw.repoDir, "repoDir");
  const available = normalizeAvailable(raw.available);
  const updatedAtMs = assertSafeTimestampMs(raw.updatedAtMs, "updatedAtMs");
  const expiresAtMs = assertSafeTimestampMs(raw.expiresAtMs, "expiresAtMs");
  if (expiresAtMs < updatedAtMs)
    throw new SessionContextError("expiresAtMs must be at least updatedAtMs");

  const result: {
    sessionId: string;
    repoDir: string;
    repo?: string;
    planPath?: string;
    ownerThread?: string;
    harness?: string;
    activeItem?: string;
    available: readonly AvailableEntry[];
    updatedAtMs: number;
    expiresAtMs: number;
  } = { sessionId, repoDir, available, updatedAtMs, expiresAtMs };

  if (Object.hasOwn(raw, "planPath"))
    result.planPath = assertAbsolutePosixPath(raw.planPath, "planPath");
  for (const key of OPTIONAL_TEXT_KEYS) {
    if (Object.hasOwn(raw, key)) result[key] = assertNonEmptyText(raw[key], key);
  }
  return result;
}

export function isContextExpired(ctx: SessionContext, nowMs: number): boolean {
  const safeNow = assertSafeTimestampMs(nowMs, "nowMs");
  return safeNow >= ctx.expiresAtMs;
}

export function getContextFieldValue(
  ctx: SessionContext,
  key: ContextFieldKey,
): string | readonly AvailableEntry[] | undefined {
  if (key === "available") return ctx.available;
  return ctx[key];
}

function cloneAvailable(entries: readonly AvailableEntry[]): AvailableEntry[] {
  return entries.map((entry) =>
    entry.efforts === undefined
      ? { provider: entry.provider, model: entry.model }
      : { provider: entry.provider, model: entry.model, efforts: [...entry.efforts] },
  );
}

function resolveFieldValue(
  name: string,
  spec: CommandContextField,
  commandSpec: CommandContextSpec,
  ctx: SessionContext | undefined,
  explicitFlags: Readonly<Record<string, unknown>>,
): { readonly present: boolean; readonly value: unknown } {
  if (Object.hasOwn(explicitFlags, name) && explicitFlags[name] !== undefined)
    return { present: true, value: explicitFlags[name] };
  if (ctx !== undefined && spec.inheritFrom !== undefined) {
    const inherited = getContextFieldValue(ctx, spec.inheritFrom);
    if (inherited !== undefined) {
      if (commandSpec.multiItem === true && spec.inheritFrom === "activeItem")
        throw new SessionContextError(
          `Ambiguous activeItem for multi-item command "${commandSpec.name}"; pass "${name}" explicitly`,
        );
      return {
        present: true,
        value: Array.isArray(inherited) ? cloneAvailable(inherited) : inherited,
      };
    }
  }
  if (Object.hasOwn(spec, "default") && spec.default !== undefined)
    return { present: true, value: spec.default };
  return { present: false, value: undefined };
}

export function resolveEffectiveArgs(
  ctx: SessionContext | undefined,
  commandSpec: CommandContextSpec,
  explicitFlags: Readonly<Record<string, unknown>>,
  nowMs?: number,
): Record<string, unknown> {
  if (!isPlainObject(explicitFlags))
    throw new SessionContextError("explicitFlags must be a plain object");
  const normalizedCtx = ctx === undefined ? undefined : validateSessionContext(ctx);
  if (normalizedCtx !== undefined && nowMs !== undefined && isContextExpired(normalizedCtx, nowMs))
    throw new SessionContextError(`Session context "${normalizedCtx.sessionId}" is expired`);

  const resolved: Record<string, unknown> = {};
  for (const name of Object.keys(commandSpec.fields).sort(compareCodePoints)) {
    const spec = commandSpec.fields[name];
    if (spec === undefined) continue;
    const result = resolveFieldValue(name, spec, commandSpec, normalizedCtx, explicitFlags);
    if (result.present) resolved[name] = result.value;
  }
  for (const name of Object.keys(explicitFlags).sort(compareCodePoints)) {
    if (!Object.hasOwn(resolved, name) && explicitFlags[name] !== undefined)
      resolved[name] = explicitFlags[name];
  }
  return resolved;
}
