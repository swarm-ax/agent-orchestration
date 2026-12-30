// Proof that the correction cycle is off (`post_cap_fix_review`), which Python reads from the
// preferences, the checkout's policy and the policy of the pull request's target.

import { targetPolicy } from "../commands-routing/select-target-policy.ts";
import { checkoutForgeRemotes } from "../commands/landing/forge/remotes.ts";
import { gatherTarget } from "../commands/landing/target-gather.ts";
import { git } from "../commands/ledger/log-repo.ts";
import { skillVersion } from "../commands/ops/usage-store.ts";
import { policyAtCommit, reviewOptionsField } from "../commands/review/entry.ts";
import { preference, type YamlMap } from "../core/entry.ts";
import { checkoutGit } from "../core/git-checkout.ts";
import { readRegularFile } from "../regular-file.ts";
import { Defer, deferNow, flagValue, type DispatchEnv, type readArgs } from "./result.ts";

// What the target's policy could say that this pass does not model.
const UNMODELLED = ["post_cap_fix_review", "skill-version"];

function satisfiedVersion(raw: string): boolean {
  const canonical = (version: string): boolean => {
    const parts = version.split(".");
    return (
      parts.length === 3 &&
      parts.every(
        (part) =>
          part.length > 0 &&
          (part.length === 1 || part[0] !== "0") &&
          part.split("").every((digit) => digit >= "0" && digit <= "9"),
      )
    );
  };
  if (!raw.startsWith(">=") || !canonical(raw.slice(2))) return false;
  const installed = skillVersion();
  if (!canonical(installed)) return false;
  const required = raw.slice(2).split(".");
  const actual = installed.split(".");
  for (let i = 0; i < 3; i++) {
    const a = actual[i] ?? "";
    const b = required[i] ?? "";
    if (a.length !== b.length) return a.length > b.length;
    if (a !== b) return a > b;
  }
  return true;
}

/** The target's tip, and the target when its policy turns the correction cycle on; defers when that
 * is unclear. Python reads the target's policy from a fetched ref, or asks the remote. */
export function targetCorrection(
  assets: YamlMap,
  env: DispatchEnv,
  args: ReturnType<typeof readArgs>,
): { tip: string | undefined; once?: ReturnType<typeof gatherTarget> } {
  // An explicit null is not "never": Python refuses it.
  const mode = preference(assets, "review.post_cap_fix_review");
  if (mode !== undefined && mode !== "never" && mode !== "once")
    deferNow("the correction cycle needs Python");
  const where = { cwd: env.repoRoot, env: env.env ?? deferNow("no environment") };
  const remotes = git(where, ["remote"]).stdout.split("\n").filter(Boolean);
  const unknown = (name: string): boolean => {
    const prefix = `refs/remotes/${name}/`;
    const sym = git(where, ["symbolic-ref", "--quiet", `${prefix}HEAD`]);
    const raw = sym.stdout;
    if (raw.split("").some((char) => char.charCodeAt(0) > 127)) return true;
    const spaces = " \t\n\v\f\r\x1c\x1d\x1e\x1f";
    let start = 0;
    let end = raw.length;
    while (start < end && spaces.includes(raw[start] ?? "")) start++;
    while (end > start && spaces.includes(raw[end - 1] ?? "")) end--;
    const target = raw.slice(start, end);
    return sym.code !== 0 || !target.startsWith(prefix) || target.length === prefix.length;
  };
  if (remotes.some(unknown)) deferNow("a default branch Python would ask the remote for");
  const readGit = checkoutGit({ cwd: env.repoRoot, env: where.env });
  const noNetwork = (): never => {
    throw new Defer("target needs Python");
  };
  const redirects: string[] = [];
  const seen = { once: false, asked: false };
  const target = gatherTarget({
    root: env.repoRoot,
    git: readGit,
    assets,
    a: {
      ref: flagValue(args, "--ref"),
      base: flagValue(args, "--base"),
      head: flagValue(args, "--head"),
    },
    state: null,
    snapshotTip: noNetwork,
    ports: {
      lsRemote: noNetwork,
      readState: noNetwork,
      forgeRemotes: (repo, names) => checkoutForgeRemotes(readGit, repo, names),
      tipPolicy: (tip) => {
        const policy = policyAtCommit(env.repoRoot, tip, readGit);
        const prod = policy.fields.get("Prod-remote");
        if (prod !== undefined) redirects.push(prod);
        // Unknown fields make the target unreviewable, but do not enable correction.
        // Keep every other error and any potentially active correction with Python.
        const raw = policy.fields.get("Review-options");
        const options = raw === undefined ? {} : reviewOptionsField(raw);
        seen.asked = true;
        // The preference applies when the target's policy does not say.
        const cycle = options && (options.post_cap_fix_review ?? mode);
        if (cycle === "once") {
          seen.once = true;
          const read = targetPolicy(env.repoRoot, tip, readGit);
          const parsed = prod === undefined ? read.parsed : { ...read.parsed, "Prod-remote": prod };
          return { ...read, parsed };
        }
        const minimum = policy.fields.get("Skill-version");
        if (
          policy.errors.some(
            (error) =>
              !error.startsWith("unknown policy key ") || error.includes("post_cap_fix_review"),
          ) ||
          policy.invalidFields.size > 0 ||
          options === null ||
          (options.post_cap_fix_review !== undefined && options.post_cap_fix_review !== "never") ||
          (minimum !== undefined && !satisfiedVersion(minimum))
        )
          throw new Defer("target policy needs Python");
        return {
          errors: [],
          invalidFields: [],
          sourceRel: policy.source ?? null,
          fields: {},
          parsed: prod === undefined ? {} : { "Prod-remote": prod },
          warnings: [],
          skillHold: null,
        };
      },
    },
  });
  if (redirects.length > 0 && target.tip === null) deferNow("the Prod-remote target is unknown");
  // Without a target policy the preference alone turns the cycle on; the replay names what is missing.
  if (seen.once || (mode === "once" && !seen.asked))
    return { tip: target.tip ?? undefined, once: target };
  for (const name of [".agents/orchestration.md", "AGENTS.md"]) {
    let text = "";
    try {
      text = readRegularFile(`${env.repoRoot}/${name}`, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") deferNow("unreadable repo policy");
    }
    const folded = text.toLowerCase();
    if (UNMODELLED.some((word) => folded.includes(word)))
      deferNow("the checkout policy may turn the correction cycle on");
  }
  return { tip: target.tip ?? undefined };
}
