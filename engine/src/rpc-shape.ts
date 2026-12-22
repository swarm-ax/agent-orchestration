import { record } from "./contracts.ts";

/** Daemon service routes reply -32602 for this error and -32603 for any other. */
export class InvalidParams extends Error {}

export type Validator<T> = (value: unknown) => value is T;
export type Shape<T> = { [K in keyof T]-?: Validator<T[K]> };

export function parse<T>(value: unknown, shape: Shape<T>, path = "params"): T {
  if (!record(value)) throw new InvalidParams(path + " must be an object");
  if (Object.keys(value).some((key) => !Object.hasOwn(shape, key)))
    throw new InvalidParams(path + " contains an unknown field");
  for (const key of Object.keys(shape) as (keyof T & string)[]) {
    const field = Object.hasOwn(value, key) ? value[key] : undefined;
    if (!shape[key](field)) throw new InvalidParams("Invalid " + path + "." + key);
  }
  return value as T;
}

export function optional<T>(validate: Validator<T>): Validator<T | undefined> {
  return (value): value is T | undefined => value === undefined || validate(value);
}

export function oneOf<const T extends readonly string[]>(...choices: T): Validator<T[number]> {
  return (value): value is T[number] => typeof value === "string" && choices.includes(value);
}

export const string: Validator<string> = (value): value is string => typeof value === "string";
export const text: Validator<string> = (value): value is string =>
  string(value) && value.trim().length > 0 && value.isWellFormed() && !value.includes("\0");
export const boolean: Validator<boolean> = (value): value is boolean => typeof value === "boolean";
export const timestamp: Validator<number> = (value): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
export const positiveInt: Validator<number> = (value): value is number =>
  timestamp(value) && value >= 1;

/** `signal` aborts when the caller leaves or the daemon stops; async routes stop with it. */
export function route<S, T>(
  shape: Shape<T>,
  execute: (services: S, params: T, signal?: AbortSignal) => unknown,
): (services: S, params: unknown, signal?: AbortSignal) => unknown {
  return (services: S, params: unknown, signal?: AbortSignal) =>
    execute(services, parse(params === undefined ? {} : params, shape), signal);
}
