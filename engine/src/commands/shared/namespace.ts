import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { usageError } from "./argv.ts";
import {
  ESCALATE_SPEC,
  LAND_CHECK_SPEC,
  LAUNCH_SPEC,
  REVIEW_ROUND_SPEC,
  SCOPE_SPEC,
  SELECT_SPEC,
  type Action,
  type CommandSpec,
} from "./namespace-specs.ts";
import { deferNow, finish, guarded, type CommandResult } from "./result.ts";

type Namespace = Record<string, unknown>;
type NamespaceEnv = { readonly cwd?: string; readonly home?: string | undefined };
type ParsedNamespace = { status: "ok"; namespace: Readonly<Namespace> } | CommandResult;

const INT_RE = pythonRegex(String.raw`^[+]?[0-9]+\Z`);
const BLANK_RE = pythonRegex(String.raw`^\s*\Z`);

const flagIndex = (spec: CommandSpec): Map<string, Action> =>
  new Map(spec.actions.flatMap((action) => action.flags.map((flag) => [flag, action] as const)));

const SCOPE_FLAGS = flagIndex(SCOPE_SPEC);
const REVIEW_FLAGS = flagIndex(REVIEW_ROUND_SPEC);
const LAND_FLAGS = flagIndex(LAND_CHECK_SPEC);
const SELECT_FLAGS = flagIndex(SELECT_SPEC);
const ESCALATE_FLAGS = flagIndex(ESCALATE_SPEC);
const LAUNCH_FLAGS = flagIndex(LAUNCH_SPEC);
const GUARDED_SPECS = new Map<string, { spec: CommandSpec; flags: Map<string, Action> }>([
  ["select", { spec: SELECT_SPEC, flags: SELECT_FLAGS }],
  ["escalate", { spec: ESCALATE_SPEC, flags: ESCALATE_FLAGS }],
  ["launch", { spec: LAUNCH_SPEC, flags: LAUNCH_FLAGS }],
  ["land-check", { spec: LAND_CHECK_SPEC, flags: LAND_FLAGS }],
]);

function initNamespace(spec: CommandSpec, harness: string | null): Namespace {
  const ns: Namespace = { current_harness: harness, cmd: spec.command };
  for (const action of spec.actions) {
    if (action.suppress === true) continue;
    ns[action.dest] = action.kind === "store_true" ? false : action.kind === "append" ? [] : null;
  }
  return ns;
}

function readGlobalHarness(
  argv: readonly string[],
  command: string,
): { harness: string | null; start: number } {
  let harness: string | null = null;
  let at = 0;
  while (at < argv.length) {
    const token = argv[at] ?? "";
    if (token === "--harness" || token.startsWith("--harness=")) {
      if (harness !== null) deferNow("repeated --harness");
      const cut = token.indexOf("=");
      const value = cut < 0 ? argv[++at] : token.slice(cut + 1);
      if (value === undefined || value.startsWith("-")) deferNow("--harness needs argparse");
      harness = value;
      at++;
      continue;
    }
    if (token === command) return { harness, start: at + 1 };
    deferNow("command needs argparse");
  }
  deferNow("missing command");
}

function coerceValue(action: Action, value: string): string | number {
  if (action.dest === "ref" && value.includes("://")) deferNow("--ref URL needs argparse");
  if (action.path === true && BLANK_RE.test(value)) deferNow("blank path option");
  if (action.int === true) {
    if (!INT_RE.test(value) || value.length > 4300) deferNow("int needs argparse");
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed)) deferNow("int needs argparse");
    if (action.choices !== undefined && !action.choices.includes(String(parsed)))
      deferNow("invalid choice");
    return parsed;
  }
  if (action.choices !== undefined && !action.choices.includes(value)) deferNow("invalid choice");
  return value;
}

function appendItem(ns: Namespace, dest: string, value: string | number): void {
  const current = ns[dest];
  if (Array.isArray(current)) current.push(value);
  else ns[dest] = [value];
}

function consumeOptional(
  action: Action,
  ns: Namespace,
  argv: readonly string[],
  at: number,
  inline: string | undefined,
): number {
  let raw = "";
  let next = at;
  if (inline !== undefined) raw = inline;
  else {
    const peek = argv[at + 1];
    if (peek !== undefined && !peek.startsWith("-")) {
      raw = peek;
      next = at + 1;
    }
  }
  const value = coerceValue(action, raw);
  if (action.kind === "append_opt") appendItem(ns, action.dest, value);
  else ns[action.dest] = value;
  return next;
}

function consumeExtend(
  action: Action,
  ns: Namespace,
  argv: readonly string[],
  at: number,
  inline: string | undefined,
): number {
  if (inline !== undefined) {
    appendItem(ns, action.dest, coerceValue(action, inline));
    return at;
  }
  let next = at;
  let count = 0;
  while (next + 1 < argv.length && !(argv[next + 1] ?? "").startsWith("-")) {
    appendItem(ns, action.dest, coerceValue(action, argv[next + 1] ?? ""));
    next++;
    count++;
  }
  if (count === 0) deferNow("extend needs argparse");
  return next;
}

function consumeAction(
  action: Action,
  ns: Namespace,
  seen: Set<string>,
  argv: readonly string[],
  at: number,
  inline: string | undefined,
): number {
  const repeatable =
    action.kind === "append" || action.kind === "extend" || action.kind === "append_opt";
  if (!repeatable && seen.has(action.dest)) deferNow("repeated flag");
  seen.add(action.dest);
  if (action.kind === "store_true") {
    if (inline !== undefined) deferNow("flag takes no value");
    ns[action.dest] = true;
    return at;
  }
  if (action.kind === "append_opt" || action.kind === "store_opt") {
    return consumeOptional(action, ns, argv, at, inline);
  }
  if (action.kind === "extend") return consumeExtend(action, ns, argv, at, inline);
  const next = inline === undefined ? at + 1 : at;
  const raw = inline ?? argv[next];
  if (raw === undefined || raw.startsWith("-")) deferNow("flag value needs argparse");
  const value = coerceValue(action, raw);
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

function parseWith(
  spec: CommandSpec,
  flags: Map<string, Action>,
  argv: readonly string[],
  env: NamespaceEnv,
  ignoreRequired?: string,
): ParsedNamespace {
  let ok: Namespace | undefined;
  const outcome = guarded(() => {
    const { harness, start } = readGlobalHarness(argv, spec.command);
    const ns = initNamespace(spec, harness);
    const seen = new Set<string>();
    let seenPositional = false;
    for (let at = start; at < argv.length; at++) {
      const token = argv[at] ?? "";
      if (token === "--" || token === "-h" || token === "--help") deferNow("flag needs argparse");
      if (spec.optionalPositional === true && !token.startsWith("-")) {
        if (seenPositional) deferNow("extra positional");
        seenPositional = true;
        ns.spec = token;
        continue;
      }
      const cut = token.indexOf("=");
      const name = cut < 0 ? token : token.slice(0, cut);
      const inline = cut < 0 ? undefined : token.slice(cut + 1);
      const action = flags.get(name);
      if (action === undefined) deferNow("flag needs argparse");
      at = consumeAction(action, ns, seen, argv, at, inline);
    }
    for (const group of spec.exclusive) {
      if (group.filter((dest) => seen.has(dest)).length > 1) deferNow("exclusive flags clash");
    }
    const missing = spec.actions
      .filter(
        (action) =>
          action.required === true && action.dest !== ignoreRequired && !seen.has(action.dest),
      )
      .map((action) => action.flags[0] ?? action.dest);
    if (missing.length > 0) {
      finish({
        status: "handled",
        exitCode: 2,
        stdout: "",
        stderr: usageError(
          spec.command,
          spec.usageTail,
          `the following arguments are required: ${missing.join(", ")}`,
        ),
      });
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

/** True when a guarded command's argv is valid for argparse; `forCacheInject` allows `--available`
 * to be supplied by the bridge and allows `launch ... -- <spec>`. */
export function isGuardedCommandValid(
  command: string,
  argv: readonly string[],
  env: NamespaceEnv = {},
  forCacheInject = false,
): boolean {
  const entry = GUARDED_SPECS.get(command);
  if (entry === undefined) return true;
  let checked = argv;
  if (forCacheInject && command === "launch") {
    const sep = argv.indexOf("--");
    if (sep >= 0) {
      const after = argv.slice(sep + 1);
      if (after.length > 1) return false;
      checked = argv.slice(0, sep);
      const parsed = parseWith(entry.spec, entry.flags, checked, env);
      return parsed.status === "ok" && (after.length === 0 || parsed.namespace.spec === undefined);
    }
  }
  const ignoreReq = forCacheInject && command === "escalate" ? "available" : undefined;
  const parsed = parseWith(entry.spec, entry.flags, checked, env, ignoreReq);
  if (parsed.status !== "ok") return false;
  if (!forCacheInject && command === "launch")
    return parsed.namespace.spec !== undefined && parsed.namespace.check_brief === null;
  return true;
}
