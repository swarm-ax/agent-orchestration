/** What `handback` and `report` read about the caller: its environment and its checkout. */
import { readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";

import { landingRemoteRepo } from "../commands/landing/forge/remotes.ts";
import { REPO, type LedgerMutationEnv } from "../commands/ledger/common.ts";
import { readIfPresent } from "../commands/ops/files.ts";
import {
  assetsPath,
  gitEnv,
  loadPolicy,
  parseYaml,
  runGit,
  spawnTextExec,
  type PolicyFile,
} from "../core/entry.ts";
import { strip } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { deferNow, type LedgerEnv } from "./types.ts";

const SKILL = new URL("../../../skills/agent-orchestration/SKILL.md", import.meta.url);
/** `_suspicious_repo`: a directory name of a disposable checkout, not a repository. */
const SUSPICIOUS = pythonRegex(
  String.raw`^unknown\Z|^\.|^t3-[a-f0-9]{6,}\Z|^wt(?:-|\Z)|-[a-f0-9]{8,}\Z`,
  "i",
);

/** A read-only Git answer from `cwd`, or undefined when Git refuses. */
export function gitAnswer(cwd: string, args: readonly string[]): string | undefined {
  const passed = gitEnv(process.env);
  if (Object.keys(process.env).some((name) => name.startsWith("GIT_") && !(name in passed)))
    deferNow("GIT_* variables need Python");
  const run = runGit(spawnTextExec, args, { cwd, env: process.env });
  return run.code === 0 ? strip(run.stdout) : undefined;
}

/** `installed_skill_version`: `metadata.version` of the SKILL.md front matter. */
function skillVersion(): string {
  const [, front = ""] = readFileSync(SKILL, "utf8").split("---\n");
  const parsed = parseYaml(front);
  const metadata = parsed instanceof Map ? parsed.get("metadata") : undefined;
  const version = metadata instanceof Map ? metadata.get("version") : undefined;
  return typeof version === "string" ? version : "unknown";
}

/**
 * A handler is only given a directory and an assets path, so the environment a written row depends
 * on (host id, zone, Git) is this process's: defer unless it is the caller's.
 */
export function callerEnv(env: LedgerEnv): LedgerMutationEnv {
  const own = assetsPath(process.env, process.env.HOME ?? "");
  if (
    resolve(env.cwd, own) !== resolve(env.cwd, env.assetsPath) ||
    realpathSync(env.cwd) !== realpathSync(process.cwd())
  )
    deferNow("a report appends to the ledger and this process has another environment");
  const built = process.env.AO_BUILD_ENGINE_VERSION ?? "";
  return { ...env, env: process.env, skillVersion: built === "" ? skillVersion() : built };
}

/** `_log_repo` for a checkout without a policy: the name its `origin` URL ends in. */
export function repoName(cwd: string): string {
  const top = gitAnswer(cwd, ["rev-parse", "--show-toplevel"]);
  if (top === undefined)
    return deferNow("a report appends to the ledger and resolves the checkout");
  const read = (file: PolicyFile): Uint8Array | undefined => {
    const body = readIfPresent(join(top, file), 1024 * 1024);
    return body === undefined ? undefined : Buffer.from(body);
  };
  if (loadPolicy(top, read).found) deferNow("the checkout declares an orchestration policy");
  const url = gitAnswer(top, ["config", "--get", "remote.origin.url"]) ?? "";
  const identity = url.includes("%") || url.includes("/.") ? null : landingRemoteRepo(url);
  const name = identity?.slice(identity.lastIndexOf("/") + 1) ?? "";
  if (!REPO.test(name) || SUSPICIOUS.test(name)) deferNow("repository name needs Python");
  return name;
}
