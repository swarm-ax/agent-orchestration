import { launchBriefPaths } from "../brief-paths.ts";
import { briefStream } from "../brief.ts";
import { aliasRepo, repoAliases, validRepoName } from "../commands/landing/identity.ts";
import { checkoutPolicy, logCheckoutRepo } from "../commands/ledger/log-repo.ts";
import { preference, type YamlMap } from "../core/entry.ts";
import { briefRef, repairBriefEngine, waitTable } from "./launch-brief.ts";
import { coordinator } from "./launch-discovery.ts";
import {
  receipt,
  selectionLedger,
  failedLaunch,
  type Compiled,
  type Offer,
  type ParsedLaunchSpec,
} from "./launch-receipt.ts";
import { compiledReviewOptions, reviewEvidence } from "./launch-review.ts";
import { action, deferNow, handled, type DispatchEnv, type DispatchResult } from "./result.ts";
export type { Compiled };
export { reviewExclusions } from "./launch-review.ts";
export type LaunchClock = {
  stamp: string;
  ms: number;
  offsetMinutes: number;
};
export type BriefOptions = {
  out?: string | undefined;
  profile?: string | undefined;
  resume?: string | undefined;
  runResume?: string | undefined;
  runId?: string | undefined;
  printBrief?: boolean;
  capabilities?: boolean;
  language?: string | undefined;
  paths: readonly string[];
  phase?: string | undefined;
  ref?: string | undefined;
  head?: string | undefined;
  parent?: string | undefined;
  docReview?: boolean | undefined;
  reviewRequired?: boolean | undefined;
  clock?: LaunchClock | undefined;
  ledger?: string | undefined;
};
export function selectedPolicy(cwd: string, env: DispatchEnv): ReturnType<typeof checkoutPolicy> {
  return checkoutPolicy({ cwd, env: env.env ?? {} }, true);
}

export type LaunchInput = {
  spec: ParsedLaunchSpec;
  r: Offer;
  assets: YamlMap;
  fields: ReadonlyMap<string, string>;
  slug: string;
  phaseRef?: string | undefined;
  repoDir: string;
  env: DispatchEnv;
  options: BriefOptions;
  specAbs: string;
  rotationLimit: () => number;
};

export function launchRepo(
  { fields, repoDir, env }: Pick<LaunchInput, "fields" | "repoDir" | "env">,
  assets: YamlMap,
): string | undefined {
  const aliases = repoAliases(assets);
  const named = fields.get("Repo-name");
  const alias = (name: string) => aliasRepo(name, aliases) ?? name;
  if (named === undefined) return logCheckoutRepo({ cwd: repoDir, env: env.env ?? {} }, alias);
  try {
    if (validRepoName(named)) return alias(named);
  } catch {
    // Non-ASCII repository names need Python's validation.
  }
  return deferNow("Repo-name needs Python");
}

export function launchRepoBase(
  rawBase: string,
  spec: ParsedLaunchSpec,
  assets: YamlMap,
  fields: ReadonlyMap<string, string>,
  repoDir: string,
  env: DispatchEnv,
): string {
  if (!spec.compiled) return rawBase;
  return launchRepo({ fields, repoDir, env }, assets) ?? rawBase;
}

export function compileLaunch(
  input: LaunchInput,
  header: string[],
  selfReview: string,
  now: Date,
  finishProbe: () => void,
): Compiled | DispatchResult {
  const { spec, r, assets, fields, env, options, specAbs } = input;
  const ref = options.ref ?? input.phaseRef ?? input.slug;
  const aliases = repoAliases(assets);
  const repo = launchRepo(input, assets);
  const fail = (message: string): DispatchResult => {
    if (options.printBrief === true) return handled(1, [], [action(message)]);
    finishProbe();
    return failedLaunch(specAbs, r.harness, message);
  };
  if (repo === undefined || repo === "")
    return fail("set Repo-name in repository policy before compiling a dispatch brief");
  const file = selectionLedger(env, { ref, repo, repoDir: input.repoDir }, options.ledger);
  const publishMode = fields.get("Publish-mode");
  const reviewOptions = compiledReviewOptions(fields.get("Review-options"));
  if (
    reviewOptions === null ||
    (publishMode !== undefined &&
      !["ready+hold", "draft+hold", "queue-on-publish"].includes(publishMode))
  )
    return fail("repair publication or review settings with orch.py policy --check");
  const keys = ["Implement", "Review", "PR", "Land", "Evidence", "Checkpoints", "Verification"];
  const policy = Object.fromEntries([...fields].filter(([key]) => keys.includes(key)));
  const acks = fields.get("Report-acks");
  const evidence =
    spec.role === "reviewer"
      ? reviewEvidence(
          { ...input, repo, ref, cliRef: options.ref, head: options.head, aliases, file },
          reviewOptions,
        )
      : { review: null };
  if ("error" in evidence) return fail(evidence.error);
  const wait = waitTable();
  if ("error" in wait) return fail(wait.error);
  const request = {
    mode: "compile",
    text: spec.briefText,
    role: spec.role,
    header,
    harness: r.harness,
    textPayload: r.harness !== "t3" && r.harness !== "codex",
    parent: options.parent ?? coordinator(env, options.capabilities),
    waitTable: wait.text,
    selection: r.ref,
    acks:
      acks === "true" || acks === "false"
        ? acks === "true"
        : preference(assets, "report_acks") === true,
    ref: briefRef(ref),
    phase: options.phase,
    docs: options.docReview,
    reviewRequired: options.reviewRequired !== false,
    selfReview,
    policy,
    publishMode,
    review: evidence.review,
  };
  const result = briefStream(JSON.stringify(request), {
    paths: options.paths,
    ledger: { file, repo, aliases, nowMs: now.getTime() },
  });
  if (!("brief" in result))
    return fail("error" in result && result.error ? result.error : repairBriefEngine);
  if (options.printBrief === true) return { message: result.brief };
  return {
    message: result.brief,
    record: receipt(
      r,
      spec,
      repo,
      ref,
      launchBriefPaths(options.paths),
      result.brief_sha,
      now,
      env,
      file,
      specAbs,
      input.rotationLimit(),
      options.clock?.stamp,
      options.ledger,
    ),
  };
}
