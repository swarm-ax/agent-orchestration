import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

import { pyRepr } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { usageError } from "./argv.ts";
import {
  DISPATCH_CHECK_SPEC,
  LAND_CHECK_SPEC,
  REVIEW_ROUND_SPEC,
  SCOPE_SPEC,
  SELECT_SPEC,
  type Action,
  type CommandSpec,
} from "./namespace-specs.ts";
import {
  buildFlagHints,
  commandExample,
  isOptionToken,
  failParent,
  parsePyInt,
  readGlobalHarness,
  refNeedsArgparse,
  resolvePrefix,
  rewriteFlagValue,
  uniqueCloseChoice,
} from "./py-argparse.ts";
import { deferNow, finish, guarded, type CommandResult } from "./result.ts";

type Namespace = Record<string, unknown>;
type NamespaceEnv = {
  readonly globalHarness?: string | undefined;
  readonly cwd?: string;
  readonly home?: string | undefined;
};
type ParsedNamespace = { status: "ok"; namespace: Readonly<Namespace> } | CommandResult;

const BLANK_RE = pythonRegex(String.raw`^\s*\Z`);

const flagIndex = (spec: CommandSpec): Map<string, Action> =>
  new Map(spec.actions.flatMap((action) => action.flags.map((flag) => [flag, action] as const)));

const SCOPE_FLAGS = flagIndex(SCOPE_SPEC);
const REVIEW_FLAGS = flagIndex(REVIEW_ROUND_SPEC);
const LAND_FLAGS = flagIndex(LAND_CHECK_SPEC);

function initNamespace(spec: CommandSpec, harness: string | undefined): Namespace {
  const ns: Namespace = { current_harness: harness ?? null, cmd: spec.command };
  for (const action of spec.actions) {
    if (action.suppress === true) continue;
    const list = action.kind === "append" && action.nullable !== true;
    ns[action.dest] = action.kind === "store_true" ? false : list ? [] : null;
  }
  return ns;
}

function fail(spec: CommandSpec, problem: string): never {
  finish({
    status: "handled",
    exitCode: 2,
    stdout: "",
    stderr: usageError(spec.command, spec.usageTail, problem),
  });
}

function flagHints(
  spec: CommandSpec,
  flags: Map<string, Action>,
  tokens: readonly string[],
): string {
  const hidden = new Set(spec.hidden ?? []);
  const visible = ["-h", "--help", ...flags.keys()].filter((flag) => !hidden.has(flag));
  const hints = buildFlagHints(spec.command, visible, tokens);
  if (hints === undefined) deferNow("flag hint needs argparse");
  return hints;
}

type ParseCtx = {
  readonly spec: CommandSpec;
  readonly flags: Map<string, Action>;
  readonly optionNames: readonly string[];
  readonly argv: readonly string[];
  readonly start: number;
  readonly env: NamespaceEnv;
  readonly validateExample: boolean;
};

function choiceError(
  ctx: ParseCtx,
  action: Action,
  flag: string,
  raw: string,
  display: string,
): never {
  const choices = action.choices ?? [];
  let message = `argument ${flag}: invalid choice: ${display}; valid values: ${choices.join("|")}`;
  if (!ctx.validateExample && action.int !== true) {
    const close = uniqueCloseChoice(raw, choices);
    if (close.defer) deferNow("invalid choice");
    if (close.value !== undefined) {
      message += `; did you mean ${pyRepr(close.value)}?`;
      const fixed = rewriteFlagValue(ctx.argv, ctx.start, raw, close.value, (name) => {
        const m = resolvePrefix(name, ctx.flags.keys(), ctx.spec.hasCheckoutAlias);
        const found =
          m.status === "exact" || m.status === "unique" ? ctx.flags.get(m.flag) : undefined;
        return found === undefined
          ? undefined
          : { isTarget: found === action, takesNoValue: found.kind === "store_true" };
      });
      if (
        fixed !== undefined &&
        parseWith(ctx.spec, ctx.flags, fixed, ctx.env, true).status === "ok"
      ) {
        message += `\ncorrected example: ${commandExample(fixed)}`;
      }
    }
  }
  fail(ctx.spec, message);
}

function coerceValue(ctx: ParseCtx, action: Action, flag: string, value: string): string | number {
  if (action.dest === "ref" && !REVIEW_ROUND_SPEC.actions.includes(action) && value.includes("://"))
    deferNow("--ref URL needs argparse");
  if (action.path === true && BLANK_RE.test(value)) deferNow("blank path option");
  let converted: string | number = value;
  if (action.int === true) {
    const parsed = parsePyInt(value);
    if (!parsed.ok) {
      if (parsed.overflow) deferNow("int needs argparse");
      fail(ctx.spec, `argument ${flag}: invalid int value: ${pyRepr(value)}`);
    }
    converted = parsed.value;
  }
  if (action.choices !== undefined && !action.choices.includes(String(converted))) {
    choiceError(ctx, action, flag, value, action.int === true ? String(converted) : pyRepr(value));
  }
  return converted;
}

function appendItem(ns: Namespace, dest: string, value: string | number): void {
  const current = ns[dest];
  if (Array.isArray(current)) current.push(value);
  else ns[dest] = [value];
}

function consumeOptional(
  ctx: ParseCtx,
  action: Action,
  flag: string,
  ns: Namespace,
  at: number,
  inline: string | undefined,
): number {
  let raw = "";
  let next = at;
  if (inline !== undefined) raw = inline;
  else {
    const peek = ctx.argv[at + 1];
    if (peek !== undefined && !isOptionToken(peek, ctx.optionNames)) {
      raw = peek;
      next = at + 1;
    }
  }
  const value = coerceValue(ctx, action, flag, raw);
  if (action.kind === "append_opt") appendItem(ns, action.dest, value);
  else ns[action.dest] = value;
  return next;
}

function consumeExtend(
  ctx: ParseCtx,
  action: Action,
  flag: string,
  ns: Namespace,
  at: number,
  inline: string | undefined,
): number {
  if (inline !== undefined) {
    appendItem(ns, action.dest, coerceValue(ctx, action, flag, inline));
    return at;
  }
  let next = at;
  let count = 0;
  while (next + 1 < ctx.argv.length && !isOptionToken(ctx.argv[next + 1] ?? "", ctx.optionNames)) {
    appendItem(ns, action.dest, coerceValue(ctx, action, flag, ctx.argv[next + 1] ?? ""));
    next++;
    count++;
  }
  if (count === 0) fail(ctx.spec, `argument ${flag}: expected at least one argument`);
  return next;
}

function recordAction(
  ctx: ParseCtx,
  action: Action,
  flag: string,
  seen: Map<string, string>,
): void {
  for (const group of ctx.spec.exclusive) {
    if (!group.includes(action.dest)) continue;
    const conflict = group.find((dest) => dest !== action.dest && seen.has(dest));
    if (conflict !== undefined) {
      fail(ctx.spec, `argument ${flag}: not allowed with argument ${seen.get(conflict)}`);
    }
  }
  if (!seen.has(action.dest)) seen.set(action.dest, flag);
}

function consumeAction(
  ctx: ParseCtx,
  action: Action,
  flag: string,
  ns: Namespace,
  at: number,
  inline: string | undefined,
): number {
  if (action.kind === "store_true") {
    if (inline !== undefined) {
      fail(ctx.spec, `argument ${flag}: ignored explicit argument ${pyRepr(inline)}`);
    }
    ns[action.dest] = true;
    return at;
  }
  if (action.kind === "append_opt" || action.kind === "store_opt") {
    return consumeOptional(ctx, action, flag, ns, at, inline);
  }
  if (action.kind === "extend") return consumeExtend(ctx, action, flag, ns, at, inline);
  const next = inline === undefined ? at + 1 : at;
  const raw = inline ?? ctx.argv[next];
  if (raw === undefined || (inline === undefined && isOptionToken(raw, ctx.optionNames))) {
    fail(ctx.spec, `argument ${flag}: expected one argument`);
  }
  const value = coerceValue(ctx, action, flag, raw);
  if (action.kind === "append") appendItem(ns, action.dest, value);
  else ns[action.dest] = value;
  return next;
}

function expandUser(path: string, home: string | undefined): string {
  if (!path.startsWith("~")) return path;
  if ((path.length > 1 && path[1] !== "/") || home === undefined) {
    deferNow("expanduser needs argparse");
  }
  let user = home;
  while (user.endsWith("/")) user = user.slice(0, -1);
  return user + path.slice(1) || "/";
}

function normalizeCheckout(spec: CommandSpec, ns: Namespace, env: NamespaceEnv): void {
  if (!spec.hasCheckoutAlias) return;
  ns._checkout_option = true;
  const directory = ns.repo;
  if (typeof directory !== "string") return;
  const home = "home" in env ? env.home : globalThis.process.env.HOME;
  const expanded = expandUser(directory, home);
  if (expanded.includes("\0") || (expanded.startsWith("//") && !expanded.startsWith("///"))) {
    deferNow("checkout path needs argparse");
  }
  const cwd = env.cwd ?? globalThis.process.cwd();
  const normalized = resolve(cwd, expanded);
  const probe = isAbsolute(expanded)
    ? expanded
    : `${cwd.endsWith("/") ? cwd : `${cwd}/`}${expanded}`;
  try {
    if (!statSync(probe).isDirectory()) deferNow("checkout is not a directory");
  } catch {
    deferNow("checkout missing or unreadable");
  }
  const forLanding = spec.command === "land-check";
  let target = normalized;
  if (expanded.split("/").includes("..")) {
    try {
      if (realpathSync.native(probe) !== realpathSync.native(normalized)) {
        if (forLanding) deferNow("landing checkout redirects through ..");
        target = expanded;
      }
    } catch {
      deferNow("checkout realpath failed");
    }
  }
  if (forLanding) ns._identity_checkout = directory;
  ns.repo = target;
  ns._repo_spelling = directory;
}

function actionLabel(spec: CommandSpec, action: Action, flag: string): string {
  // The exact checkout alias is a separate, hidden argparse action.
  return spec.hasCheckoutAlias && flag === "--repo-dir" ? flag : action.flags.join("/");
}

function unknownLongOptions(ctx: ParseCtx): string[] {
  const unknown: string[] = [];
  for (const token of ctx.argv.slice(ctx.start)) {
    if (token === "--") break;
    const flag = token.split("=", 1)[0] ?? "";
    if (flag.startsWith("--") && resolvePrefix(flag, ctx.optionNames).status === "none") {
      unknown.push(token);
    }
  }
  return unknown;
}

function parseWith(
  spec: CommandSpec,
  flags: Map<string, Action>,
  argv: readonly string[],
  env: NamespaceEnv,
  validateExample = false,
): ParsedNamespace {
  let ok: Namespace | undefined;
  const outcome = guarded(() => {
    const { harness, start } = readGlobalHarness(argv, spec.command);
    const optionNames = ["--help", ...flags.keys()];
    const ctx: ParseCtx = { spec, flags, optionNames, argv, start, env, validateExample };
    if (refNeedsArgparse(argv.slice(start), optionNames, spec.hasCheckoutAlias))
      deferNow("--ref URL needs argparse");
    const ns = initNamespace(spec, harness ?? env.globalHarness);
    const seen = new Map<string, string>();
    const extras: string[] = [];
    for (let at = start; at < argv.length; at++) {
      const token = argv[at] ?? "";
      if (token.startsWith("-h")) deferNow("flag needs argparse");
      if (token === "--") {
        extras.push(...argv.slice(at));
        break;
      }
      const cut = token.indexOf("=");
      const name = cut < 0 ? token : token.slice(0, cut);
      const inline = cut < 0 ? undefined : token.slice(cut + 1);
      const match = resolvePrefix(name, optionNames, spec.hasCheckoutAlias);
      if (match.status === "ambiguous") {
        fail(spec, `ambiguous option: ${token} could match ${match.matches.join(", ")}`);
      }
      const action = match.status === "none" ? undefined : flags.get(match.flag);
      if (match.status !== "none" && match.flag === "--help") deferNow("flag needs argparse");
      if (action === undefined || match.status === "none") {
        extras.push(token);
        continue;
      }
      const label = actionLabel(spec, action, match.flag);
      at = consumeAction(ctx, action, label, ns, at, inline);
      recordAction(ctx, action, label, seen);
    }
    const missing = spec.actions
      .filter((action) => action.required === true && !seen.has(action.dest))
      .map((action) => action.flags.join("/"));
    if (missing.length > 0) {
      let problem = `the following arguments are required: ${missing.join(", ")}`;
      const unknown = unknownLongOptions(ctx);
      if (unknown.length > 0) {
        problem += `\nunrecognized arguments: ${unknown.join(" ")}${flagHints(spec, flags, unknown)}`;
      }
      fail(spec, problem);
    }
    if (spec.oneOf !== undefined && !spec.oneOf.some((dest) => seen.has(dest))) {
      const names = spec.oneOf.map(
        (dest) => spec.actions.find((a) => a.dest === dest)?.flags.join("/") ?? dest,
      );
      fail(spec, `one of the arguments ${names.join(" ")} is required`);
    }
    if (extras.length > 0) {
      failParent(`unrecognized arguments: ${extras.join(" ")}${flagHints(spec, flags, extras)}`);
    }
    normalizeCheckout(spec, ns, env);
    ok = ns;
    return { status: "handled", exitCode: 0, stdout: "", stderr: "" };
  });
  return ok === undefined ? outcome : { status: "ok", namespace: ok };
}

export function parseScope(argv: readonly string[], env: NamespaceEnv = {}): ParsedNamespace {
  return parseWith(SCOPE_SPEC, SCOPE_FLAGS, argv, env);
}

export function parseReviewRound(argv: readonly string[], env: NamespaceEnv = {}): ParsedNamespace {
  return parseWith(REVIEW_ROUND_SPEC, REVIEW_FLAGS, argv, env);
}

export function parseLandCheck(argv: readonly string[], env: NamespaceEnv = {}): ParsedNamespace {
  return parseWith(LAND_CHECK_SPEC, LAND_FLAGS, argv, env);
}

/** A URL `_safe_ref_args` keeps as given. It cleans any other before the fingerprint. */
const PLAIN_PR_URL = pythonRegex(
  String.raw`^https://[a-z0-9.-]+(?:/[A-Za-z0-9_.~-]+)+/pull/[1-9][0-9]*\Z`,
);

/** `vars(args)` of the gate commands: only a keyed call reads it, for its fingerprint. */
export function parseGate(
  command: string,
  argv: readonly string[],
  env: NamespaceEnv,
): ParsedNamespace {
  if (command === "review-round") {
    const parsed = parseReviewRound(argv, env);
    const ref = parsed.status === "ok" ? String(parsed.namespace["ref"]) : "";
    if (!ref.includes("://") || PLAIN_PR_URL.test(ref)) return parsed;
    return { status: "defer", reason: "--ref URL needs argparse" };
  }
  if (command === "land-check") return parseLandCheck(argv, env);
  const spec = command === "select" ? SELECT_SPEC : DISPATCH_CHECK_SPEC;
  return parseWith(spec, flagIndex(spec), argv, env);
}
