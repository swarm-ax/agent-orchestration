import { lstatSync, realpathSync, statSync } from "node:fs";
import { basename, dirname } from "node:path";

import { ASSETS_ENV, DEFAULT_ASSETS } from "../../core/assets.ts";
import { expandUser, pyJoin, pyNormpath } from "../shared/paths.ts";
import { deferNow } from "../shared/result.ts";
import type { Env, ParsedLiveProbe } from "./probe-live-args.ts";

export type ProbePath = {
  readonly shown: string;
  readonly raw: string;
  readonly lexical: string;
};

export type ProbeAccountIdentity =
  | { readonly kind: "known"; readonly name: string; readonly home: string }
  | { readonly kind: "unknown" };
export type ProbeIdentitySource = ProbeAccountIdentity | (() => ProbeAccountIdentity);

function checkPath(value: string): void {
  if (value.includes("\0") || value.includes("\ufffd") || Buffer.from(value).toString() !== value)
    deferNow("probe path needs Python");
}

export function probePath(cwd: string, shown: string): ProbePath {
  if (!cwd.startsWith("/")) deferNow("live probe cwd");
  const raw = pyJoin(cwd, shown);
  checkPath(raw);
  return { shown, raw, lexical: pyNormpath(raw) };
}

export function probeAccountSetting(
  source: "codex" | "claude",
  configured: unknown,
  env: Env,
): string {
  if (typeof configured === "string" && configured !== "") return configured;
  return source === "codex" ? env.CODEX_HOME || "~/.codex" : env.CLAUDE_CONFIG_DIR || "~/.claude";
}

export type ProbeCaller = ReturnType<typeof probeCaller>;

export function probeCaller(cwd: string, input: Env, source: ProbeIdentitySource) {
  if (!cwd.startsWith("/")) deferNow("live probe cwd");
  checkPath(cwd);
  const env: Env = { ...input };
  let identity: ProbeAccountIdentity | undefined;
  const accountHome = (user?: string): string | undefined => {
    identity ??= typeof source === "function" ? source() : source;
    return identity.kind === "known" &&
      (user === undefined || identity.name === user) &&
      identity.home.startsWith("/")
      ? identity.home
      : undefined;
  };
  const expanded = new Map<string, ProbePath>();
  const userPath = (setting: string, admit = true): ProbePath => {
    const cached = expanded.get(setting);
    if (cached !== undefined) return cached;
    if (!admit) deferNow("probe account changed during write");
    let shown = setting;
    if (setting.startsWith("~")) {
      const slash = setting.indexOf("/");
      const user = setting.slice(1, slash === -1 ? undefined : slash);
      const base = user === "" ? (env.HOME ?? accountHome()) : accountHome(user);
      const tail = slash === -1 ? "" : setting.slice(slash);
      shown =
        expandUser(`~${tail}`, base) ?? deferNow("probe home needs caller account resolution");
    }
    const path = probePath(cwd, shown);
    expanded.set(setting, path);
    return path;
  };
  return {
    cwd,
    env,
    get home() {
      return env.HOME ?? accountHome();
    },
    userPath,
    assets: (given: string | undefined) =>
      given === undefined && !env[ASSETS_ENV]
        ? userPath(`~/${DEFAULT_ASSETS}`)
        : probePath(cwd, given ?? env[ASSETS_ENV] ?? ""),
  };
}

export function probeFiles(
  caller: ProbeCaller,
  args: Pick<ParsedLiveProbe, "assets" | "ledger" | "catalog">,
) {
  const assets = caller.assets(args.assets);
  const sibling = dirname(assets.lexical);
  return {
    assets,
    ledger:
      args.ledger === undefined
        ? pyJoin(sibling, "ledger.jsonl")
        : probePath(caller.cwd, args.ledger).raw,
    catalog: args.catalog === undefined ? undefined : probePath(caller.cwd, args.catalog).raw,
    cacheDir: pyJoin(sibling, "usage-cache"),
  };
}

// Resolve an existing parent using the kernel order, then retain only ordinary missing names.
// If an absent component is traversed with `..`, normalizing first could name a different file.
export function probeFileInRealParent(raw: string): string {
  const leaf = basename(raw);
  if (raw.endsWith("/") || leaf === "." || leaf === "..") deferNow("probe needs a file path");
  const missing = [leaf];
  for (let at = dirname(raw); ; at = dirname(at)) {
    try {
      const real = realpathSync.native(at);
      if (!statSync(real).isDirectory()) deferNow("probe path parent is not a directory");
      return pyJoin(real, missing.reverse().join("/"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const name = basename(at);
    if (
      name === "." ||
      name === ".." ||
      at === dirname(at) ||
      lstatSync(at, { throwIfNoEntry: false })
    )
      deferNow("probe path has an unresolved parent");
    missing.push(name);
  }
}
