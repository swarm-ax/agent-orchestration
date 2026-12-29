// Unlike landing, review may use the checkout policy when a target field is invalid.
// Keep the target diagnostics so cap_target_options can still reject an invalid override.
import { spawnUtf8Exec, type YamlMap } from "../../core/entry.ts";
import * as ld from "../landing/entry.ts";
import * as f from "../landing/forge/entry.ts";
import { nodeCheckoutGit, nodeReadJson, tipFields } from "../landing/node-target.ts";
import { compatibilityWarnings } from "../selection/policy-version.ts";
import type { Env, Print } from "./node-round-helpers.ts";
import * as ad from "./round-adapters.ts";
import { repairMinimum, version } from "./round-policy.ts";

function invalidOption(raw: string): string {
  const parsed = ad.typed("Review-options", raw)?.[0];
  const post = "post_cap_fix_review";
  return parsed?.has(post) === true && ad.REVIEW_OPTION_CHECKS[post]?.(parsed.get(post)) !== true
    ? "Review-options.post_cap_fix_review"
    : "Review-options";
}

export function reviewTargetReader(
  root: string,
  assets: YamlMap,
  env: Env,
  emit: Print,
  display = root,
): ld.TargetReader {
  const read = ld.faithfulGit(nodeCheckoutGit({ cwd: root, env, out: emit }, root), root);
  const git: ad.Git = (args, input) => {
    const result = read(args, input);
    // Outside Git, Python's _remote_names sees an empty listing.
    if (
      args.length === 1 &&
      args[0] === "remote" &&
      result.code === 128 &&
      result.stdoutBytes.length === 0
    )
      return { code: 0, stdoutBytes: result.stdoutBytes, stdout: "", stderr: "", text: "" };
    return result;
  };
  const { lsRemote, forgeRemotes } = f.remotePorts({ exec: spawnUtf8Exec, git, root, env });
  function tipPolicy(tip: string): ld.TipPolicy | null {
    let p;
    try {
      p = ad.policyAtCommit(root, tip, git);
    } catch (error) {
      if (error instanceof f.PyValueError) return null;
      throw error;
    }
    const fields = new Map(p.fields);
    for (const key of p.invalidFields) fields.delete(key);
    const invalidFields = new Set(p.invalidFields);
    const errors = [...p.errors];
    const raw = fields.get("Review-options");
    const unknown: string[][] = [];
    const options = raw === undefined ? undefined : ad.reviewOptionsField(raw, unknown);
    if (options === null) {
      errors.push(invalidOption(raw ?? ""));
      invalidFields.add("Review-options");
    }
    fields.delete("Review-options");
    const skill = fields.get("Skill-version");
    fields.delete("Skill-version");
    const invalid = skill !== undefined && (!skill.startsWith(">=") || !version(skill.slice(2)));
    if (invalid) {
      invalidFields.add("Skill-version");
      errors.push(repairMinimum(p));
    }
    const messages = compatibilityWarnings(root, p, unknown, env.HOME).map((line) =>
      line.slice("warning: ".length),
    );
    const skillHold = invalidFields.has("Skill-version")
      ? repairMinimum(p)
      : (messages[unknown.length] ?? null);
    const rest = tipFields({ ...p, fields, invalidFields: new Set() }, () => new Set());
    const parsed = { ...rest.parsed };
    if (options) parsed["Review-options"] = options as ld.JsonObject;
    if (skill !== undefined && !invalid) parsed["Skill-version"] = skill;
    return {
      ...rest,
      warnings: messages.slice(0, unknown.length),
      parsed,
      fields: Object.fromEntries(p.fields),
      errors,
      invalidFields: [...invalidFields],
      skillHold,
    };
  }
  const ports = { lsRemote, forgeRemotes, tipPolicy, readState: nodeReadJson(env, root) };
  return ld.targetReader({ git, root: display, assets, emit, ports });
}
