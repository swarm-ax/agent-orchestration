import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

import { flagText, parseFlags, type Spec } from "../../commands-retro/argv.ts";
import { deferNow, type RetroEnv } from "../../commands-retro/types.ts";
import type { Exec } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { policyAtCommit } from "../review/policy-at-commit.ts";
import { reviewCommit, reviewGit } from "../review/refs.ts";
import { handled, type CommandResult } from "../shared/result.ts";

const STEERING = pythonRegex(
  String.raw`^(?:AO_|ORCH_|GIT_(?!EDITOR\Z)|AGENT_ORCHESTRATION_(?!ASSETS\Z))`,
);
const LANDING_BAD_SHA = "action: hold landing; pass fetched commit SHAs with --base and --head";
const LANDING_NO_POLICY =
  "action: hold landing; configure Retro lanes and Retro land in the trusted base, then rerun retro-check --landing-lane";

const LANDING_SPEC: Spec = {
  command: "retro-check",
  usageTail: " (scale: --full --help)",
  valued: {
    "--repo": null,
    "--landing-lane": ["direct", "reviewed-pr", "owner-decision"],
    "--base": null,
    "--head": null,
    "--repo-dir": null,
  },
  switches: [],
  required: ["--repo"],
  exclusive: [],
};

const nodeExec: Exec = (request) => {
  try {
    const out = execFileSync(request.file, [...request.args], {
      cwd: request.cwd,
      env: request.env,
      input: request.input,
      timeout: request.timeoutMs,
      encoding: "buffer",
      stdio: ["pipe", "pipe", "pipe"],
    });
    return { kind: "exit", status: 0, stdout: out, stderr: new Uint8Array() };
  } catch (err) {
    const e = err as { code?: string; status?: number; stdout?: Uint8Array; stderr?: Uint8Array };
    if (e.code === "ETIMEDOUT") return { kind: "timeout" };
    if (typeof e.status === "number")
      return {
        kind: "exit",
        status: e.status,
        stdout: e.stdout ?? new Uint8Array(),
        stderr: e.stderr ?? new Uint8Array(),
      };
    return { kind: "error", message: String(err) };
  }
};

export function runLandingLane(argv: readonly string[], env: RetroEnv): CommandResult {
  const flags = parseFlags(LANDING_SPEC, argv);
  if (!flags.has("--landing-lane")) deferNow("not a landing lane check");
  if (Object.keys(env.env ?? {}).some((key) => STEERING.test(key))) deferNow("steering variable");
  if (env.assetsPath === "" || env.assetsPath.startsWith("~"))
    deferNow("assets path needs expansion");
  resolve(env.cwd, env.assetsPath);
  const root = flagText(flags, "--repo-dir") ?? env.cwd;
  const git = reviewGit(nodeExec, { cwd: root, env: env.env ?? {} });
  const baseArg = flagText(flags, "--base");
  const headArg = flagText(flags, "--head");
  const base = reviewCommit(git, baseArg);
  const head = reviewCommit(git, headArg);
  if (base === undefined || head === undefined || baseArg === "HEAD" || headArg === "HEAD")
    return handled(3, [LANDING_BAD_SHA]);
  const policy = policyAtCommit(root, base, git);
  if (policy.errors.length > 0) deferNow("trusted base policy has errors");
  if (
    policy.fields.has("Retro lanes") ||
    policy.invalidFields.has("Retro lanes") ||
    policy.invalidFields.has("Retro")
  )
    deferNow("trusted base configures or invalidates retro lanes");
  return handled(3, [LANDING_NO_POLICY]);
}
