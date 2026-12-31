import { join } from "node:path";

import { spawnTextExec, type Exec } from "../../core/entry.ts";
import { readRegularFile, statSync } from "../../regular-file.ts";
import { parseScope } from "../shared/namespace.ts";
import { globRegExp } from "./glob.ts";
import { isSafeRef, reviewGit } from "./refs.ts";
import { scopeWarnings } from "./scope-policy.ts";
import { scopeReceipt } from "./scope-receipt.ts";
import { routeTask } from "./scope-task.ts";
import { runScope, type ScopeRequest } from "./scope.ts";

export interface ScopeCommandContext {
  globalHarness?: string | undefined;
  harnessArgv?: readonly string[] | undefined;
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  home?: string | undefined;
  exec?: Exec | undefined;
}

export type ScopeCommandResult =
  | { status: "handled"; exitCode: number; stdout: string; stderr: string }
  | { status: "defer"; reason: string };

const defer = (reason: string): ScopeCommandResult => ({ status: "defer", reason });

function readUntracked(root: string, path: string): Uint8Array {
  const target = join(root, path);
  if (!statSync(target).isFile()) throw new Error("not a regular file");
  return readRegularFile(target);
}

function readExpect(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return [];
  const patterns: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    try {
      globRegExp(item);
    } catch {
      return undefined;
    }
    patterns.push(item);
  }
  return patterns;
}

function deferReason(ns: Readonly<Record<string, unknown>>): string | undefined {
  if (ns.idempotency_key !== undefined) return "scope --idempotency-key needs Python";
  if (ns.author === null && ns.author_role === null && ns.ref === null && ns.ledger !== null) {
    return "scope implementation receipt needs Python";
  }
  return undefined;
}

function scopeRequest(
  ns: Readonly<Record<string, unknown>>,
  base: string,
  expect: string[],
): ScopeRequest {
  return {
    base,
    head: typeof ns.head === "string" ? ns.head : undefined,
    maxFiles: typeof ns.max_files === "number" ? ns.max_files : undefined,
    maxLines: typeof ns.max_lines === "number" ? ns.max_lines : undefined,
    expect,
    full: ns.full === true,
  };
}

/** Runs `scope` over real git and filesystem ports, deferring unported routes silently. */
export function runScopeCommand(
  argv: readonly string[],
  ctx: ScopeCommandContext,
): ScopeCommandResult {
  const parsed = parseScope([...(ctx.harnessArgv ?? []), "scope", ...argv], ctx);
  if (parsed.status !== "ok") return parsed;
  const ns = parsed.namespace;
  const skip = deferReason(ns);
  if (skip !== undefined) return defer(skip);
  const base = ns.base;
  if (typeof base !== "string" || !isSafeRef(base)) return defer("scope unsafe base needs Python");
  const expect = readExpect(ns.expect);
  if (expect === undefined) return defer("scope invalid --expect glob needs Python");
  const root = typeof ns.repo === "string" && ns.repo !== "" ? ns.repo : ctx.cwd;
  let warnings: string;
  try {
    warnings = scopeWarnings(root, { ...ctx.env }, ctx.home ?? ctx.env.HOME ?? "");
  } catch {
    return defer("scope compatibility warning needs Python");
  }
  const result =
    routeTask(ns, root, ctx) ?? diffScope(ns, ctx, root, scopeRequest(ns, base, expect), argv);
  return result.status === "handled"
    ? {
        status: "handled",
        exitCode: result.exitCode,
        stdout: warnings + result.stdout,
        stderr: result.stderr,
      }
    : result;
}

function diffScope(
  ns: Readonly<Record<string, unknown>>,
  ctx: ScopeCommandContext,
  root: string,
  request: ScopeRequest,
  argv: readonly string[],
): ScopeCommandResult {
  const receipt = ns.author !== null || ns.author_role !== null || ns.ref !== null;
  const git = reviewGit(ctx.exec ?? spawnTextExec, {
    cwd: root,
    env: receipt ? { ...ctx.env, GIT_OPTIONAL_LOCKS: "0" } : ctx.env,
    keepEnv: ["GIT_*"],
  });
  try {
    let range: { base: string; head: string } | undefined;
    const outcome = runScope(
      // scope_cmd asks Git for one merge base, including on criss-cross histories.
      (args, input) =>
        git(args[0] === "merge-base" ? ["merge-base", "--", ...args.slice(2)] : args, input),
      (path) => readUntracked(root, path),
      request,
      (from, to) => {
        range = { base: from, head: to };
      },
    );
    if (receipt && range !== undefined) {
      const result = scopeReceipt(ns, ctx, root, git, range, outcome.lines, [
        ...(ctx.harnessArgv ?? []),
        "scope",
        ...argv,
      ]);
      // Python prints the receipt before reporting a failed diff.
      return result.status === "handled" && result.exitCode === 0
        ? {
            status: "handled",
            exitCode: outcome.code,
            stdout: result.stdout,
            stderr: result.stderr,
          }
        : result;
    }
    return {
      status: "handled",
      exitCode: outcome.code,
      stdout: outcome.lines.map((line) => `${line}\n`).join(""),
      stderr: "",
    };
  } catch {
    return defer("scope diff needs Python");
  }
}
