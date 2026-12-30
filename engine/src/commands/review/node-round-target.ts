// `review-round`'s target over the landing readers: land-check's facts, tip policy and `ls-remote`.
import { checkoutGit } from "../../review-pack/hermetic-git.ts";
import { promoteTarget } from "../landing/entry.ts";
import * as h from "./node-round-helpers.ts";
import { reviewTargetReader } from "./round-target-reader.ts";

export { checkoutGit };

export function nodeTarget(
  a: h.Row,
  root: string,
  s: h.RoundAssets,
  env: h.Env,
  emit: h.Print,
  cached?: import("./refs.ts").Git,
  display = root,
): import("./round-inputs.ts").RoundTarget {
  if (h.isSet(a.forge_state)) h.defer("--forge-state is not ported");
  // Python's `_policy` reads no catalog, so a `Models` family is never rejected.
  const reader = reviewTargetReader(root, s.map, env, emit, display);
  const t = reader.gather(a, null);
  for (const w of t.warnings) emit(`warning: ${w}`);
  if (t.rangeError !== "")
    emit(`warning: target policy unused: ${t.rangeError}, so the checkout policy applies`);
  else if (t.error !== "")
    emit("warning: the target policy is invalid, so the checkout policy applies");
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
    promote: (args, base, reviewedHead) =>
      promoteTarget(args, t, cached ?? checkoutGit({ cwd: root, env }), base, reviewedHead, emit),
    gathered: t,
  };
}
