// `review-round`'s target over the landing readers: land-check's facts, tip policy and `ls-remote`.
import { checkoutGit } from "../../review-pack/hermetic-git.ts";
import { landingHighRisk, LandingError } from "../landing/entry.ts";
import { nodeTargetReader } from "../landing/node-target.ts";
import * as h from "./node-round-helpers.ts";

export { checkoutGit };

export function nodeTarget(
  a: h.Row,
  root: string,
  s: h.RoundAssets,
  env: h.Env,
  emit: h.Print,
  cached?: import("./refs.ts").Git,
): import("./round-inputs.ts").RoundTarget {
  if (h.isSet(a.forge_state)) h.defer("--forge-state is not ported");
  // Python's `_policy` reads no catalog, so a `Models` family is never rejected.
  const reader = nodeTargetReader(
    { env, cwd: root, out: emit },
    root,
    s.map,
    emit,
    () => new Set(),
  );
  const t = reader.gather(a, null);
  if (t.error.includes("post_cap_fix_review")) h.defer("post_cap_fix_review");
  for (const w of t.warnings) emit(`warning: ${w}`);
  if (t.rangeError !== "")
    emit(`warning: target policy unused: ${t.rangeError}, so the checkout policy applies`);
  else if (t.error !== "")
    emit("warning: the target policy is invalid, so the checkout policy applies");
  /** Python's `promote` would raise the row's risk, or cannot classify the diff. */
  const mayPromote = (base: string, head: string): boolean => {
    if (t.error !== "" || t.rangeError !== "") return false;
    const git = cached ?? checkoutGit({ cwd: root, env });
    try {
      return landingHighRisk({ base, head }, git, t.policy);
    } catch (error) {
      if (error instanceof LandingError || error instanceof h.Defer) return true;
      throw error;
    }
  };
  const reviewable = t.fresh && t.error === "" && t.rangeError === "";
  const { head, branch, tip, remote } = t;
  return {
    reviewable,
    ...(reviewable && head !== null && branch !== null && branch !== "" && tip !== null
      ? { version: { head, target: [branch, tip, remote] as const } }
      : {}),
    policy: t.policy,
    skillHold: t.skillHold ?? undefined,
    tip: t.tip ?? undefined,
    mayPromote,
    gathered: t,
  };
}
