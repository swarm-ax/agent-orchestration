import { dirname } from "node:path";

import { ASSETS_ENV, DEFAULT_ASSETS } from "../../core/assets.ts";
import { expandUser, pyJoin, pyNormpath } from "../shared/paths.ts";
import { deferNow } from "../shared/result.ts";
import type { Env, ParsedLiveProbe } from "./probe-live-args.ts";
import { resolveAssetsTarget } from "./transaction.ts";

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
  const raw = pyJoin(cwd, shown);
  checkPath(raw);
  return { shown, raw, lexical: pyNormpath(raw) };
}

export function probeAccountSetting(source: "codex" | "claude", value: unknown, env: Env): string {
  if (typeof value === "string" && value !== "") return value;
  return source === "codex" ? env.CODEX_HOME || "~/.codex" : env.CLAUDE_CONFIG_DIR || "~/.claude";
}

export type ProbeCaller = ReturnType<typeof probeCaller>;

export function probeCaller(cwd: string, input: Env, source: ProbeIdentitySource) {
  if (!cwd.startsWith("/")) deferNow("live probe cwd");
  checkPath(cwd);
  const env: Env = { ...input };
  let identity: ProbeAccountIdentity | undefined;
  const accountHome = (user?: string): string | undefined => {
    identity ??= { ...(typeof source === "function" ? source() : source) };
    if (identity.kind === "unknown" || (user !== undefined && user !== identity.name)) return;
    return identity.home.startsWith("/") ? identity.home : undefined;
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
  };
}

export function probeFiles(
  caller: ProbeCaller,
  args: Pick<ParsedLiveProbe, "assets" | "ledger" | "catalog">,
) {
  const raw = args.assets ?? caller.env[ASSETS_ENV];
  const assets = raw ? probePath(caller.cwd, raw) : caller.userPath(`~/${DEFAULT_ASSETS}`);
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

export const probeFileInRealParent = (raw: string): string =>
  resolveAssetsTarget(raw, undefined, { requireOpenable: true, followLeaf: false });
