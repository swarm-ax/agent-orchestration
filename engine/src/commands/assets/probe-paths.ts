import { userInfo } from "node:os";
import { dirname } from "node:path";

import { ASSETS_ENV, DEFAULT_ASSETS } from "../../core/assets.ts";
import { expandUser, pyJoin, pyNormpath } from "../shared/paths.ts";
import { deferNow } from "../shared/result.ts";
import { AssetsTargetError } from "./lock.ts";
import type { Env, ParsedLiveProbe } from "./probe-live-args.ts";
import { resolveAssetsTarget, type AssetsFileOps } from "./transaction.ts";

export type ProbePath = Readonly<{ shown: string; raw: string; lexical: string }>;
type ProbeAccountIdentity = { kind: "known"; name: string; home: string } | { kind: "unknown" };
export type ProbeIdentitySource = ProbeAccountIdentity | (() => ProbeAccountIdentity);
export function localProbeAccount(): ProbeAccountIdentity {
  try {
    const { uid, username, homedir } = userInfo();
    if (uid === process.getuid?.()) return { kind: "known", name: username, home: homedir };
  } catch {
    return { kind: "unknown" };
  }
  return { kind: "unknown" };
}
function checkPath(value: string): void {
  if (value.includes("\0") || value.includes("\ufffd") || Buffer.from(value).toString() !== value)
    deferNow("probe path needs Python");
}
export const probeRawPath = (cwd: string, shown: string): string | undefined =>
  cwd.startsWith("/") ? pyJoin(cwd, shown) : undefined;
export function probePath(cwd: string, shown: string): ProbePath {
  const raw = probeRawPath(cwd, shown) ?? deferNow("live probe cwd");
  checkPath(raw);
  return { shown, raw, lexical: pyNormpath(raw) };
}
export function probeAccountSetting(source: "codex" | "claude", value: unknown, env: Env): string {
  if (typeof value === "string" && value !== "") return value;
  const fromEnv = source === "codex" ? env.CODEX_HOME : env.CLAUDE_CONFIG_DIR;
  return fromEnv === undefined || fromEnv === "" ? `~/.${source}` : fromEnv;
}
export type ProbeCaller = {
  readonly cwd: string;
  readonly env: Env;
  readonly home: string | undefined;
  readonly userPath: (path: string, admit?: boolean, unknownHome?: string) => ProbePath;
};
export function probeCaller(cwd: string, input: Env, source: ProbeIdentitySource): ProbeCaller {
  if (!cwd.startsWith("/")) deferNow("live probe cwd");
  checkPath(cwd);
  const env: Env = { ...input };
  let identity: ProbeAccountIdentity | undefined;
  const accountHome = (user?: string): string | undefined => {
    identity ??= Object.assign({}, typeof source === "function" ? source() : source);
    if (identity.kind === "unknown" || (user !== undefined && user !== identity.name)) return;
    return identity.home.startsWith("/") ? identity.home : undefined;
  };
  const home = env.HOME ?? accountHome();
  const expanded = new Map<string, ProbePath>();
  const userPath: ProbeCaller["userPath"] = (setting, admit = true, unknownHome) => {
    const cached = expanded.get(setting);
    if (cached !== undefined) return cached;
    if (!admit) deferNow("probe account changed during write");
    let shown = setting;
    if (setting.startsWith("~")) {
      const [name = "~"] = setting.split("/", 1);
      const base = name === "~" ? home : accountHome(name.slice(1));
      shown =
        expandUser(`~${setting.slice(name.length)}`, base) ??
        deferNow(unknownHome ?? "probe home needs caller account resolution");
    }
    const path = probePath(cwd, shown);
    expanded.set(setting, path);
    return path;
  };
  return { cwd, env, home, userPath };
}
export function probeFiles(
  caller: ProbeCaller,
  args: Pick<ParsedLiveProbe, "assets" | "ledger" | "catalog">,
): { assets: ProbePath; ledger: string; catalog: string | undefined; cacheDir: string } {
  const raw = args.assets ?? caller.env[ASSETS_ENV] ?? "";
  const assets = raw === "" ? caller.userPath(`~/${DEFAULT_ASSETS}`) : probePath(caller.cwd, raw);
  const sibling = dirname(assets.lexical);
  return {
    assets,
    ledger: probePath(caller.cwd, args.ledger ?? pyJoin(sibling, "ledger.jsonl")).raw,
    catalog: args.catalog === undefined ? undefined : probePath(caller.cwd, args.catalog).raw,
    cacheDir: pyJoin(sibling, "usage-cache"),
  };
}
export const settingsFile = (home: ProbePath, file: string): string => pyJoin(home.lexical, file);
export function admitPath(
  raw: string,
  ops?: AssetsFileOps,
  options?: { requireOpenable?: boolean; followLeaf?: boolean; keepAccess?: boolean },
): string {
  try {
    return resolveAssetsTarget(raw, ops, { requireOpenable: true, ...options });
  } catch (error) {
    if (!(error instanceof AssetsTargetError)) throw error;
    if (
      options?.keepAccess === true &&
      (error.message.includes("(EACCES)") || error.message.includes("(EPERM)"))
    )
      throw error;
    deferNow("probe path needs Python");
  }
}
