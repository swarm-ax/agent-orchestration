import { readFileSync } from "node:fs";

import { briefMatchPaths, launchBriefPaths } from "../brief-paths.ts";
import { briefStream } from "../brief.ts";
import { aliasRepo, repoAliases, validRepoName } from "../commands/landing/identity.ts";
import { checkoutPolicy, logCheckoutRepo } from "../commands/ledger/log-repo.ts";
import { preference, type YamlMap } from "../core/entry.ts";
import { skillFile } from "../skill-dir.ts";
import {
  receipt,
  selectionLedger,
  failedLaunch,
  type Compiled,
  type Offer,
  type ParsedLaunchSpec,
} from "./launch-receipt.ts";
import { reviewEvidence } from "./launch-review.ts";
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
  language?: string | undefined;
  paths: readonly string[];
  phase?: string | undefined;
  ref?: string | undefined;
  clock?: LaunchClock | undefined;
  ledger?: string | undefined;
};
export function requireBriefPaths(options: BriefOptions): void {
  try {
    briefMatchPaths(launchBriefPaths(options.paths));
  } catch {
    deferNow("compiled launch needs Python path diagnostics");
  }
}

export function selectedPolicy(cwd: string, env: DispatchEnv): ReturnType<typeof checkoutPolicy> {
  return checkoutPolicy({ cwd, env: env.env ?? {} }, true);
}

function waitTable(): string {
  try {
    return readFileSync(skillFile("references/harnesses.md"), "utf8")
      .replaceAll("\r\n", "\n")
      .replaceAll("\r", "\n");
  } catch {
    return deferNow("compiled launch needs harness wait guidance");
  }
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
  if (named === undefined) return logCheckoutRepo({ cwd: repoDir, env: env.env ?? {} }, aliases);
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

function publicationMode(
  fields: ReadonlyMap<string, string>,
  role: ParsedLaunchSpec["role"],
): string | undefined {
  const mode = fields.get("Publish-mode");
  if (
    (fields.has("Review-options") && role !== "reviewer") ||
    (mode !== undefined && !["ready+hold", "draft+hold", "queue-on-publish"].includes(mode))
  )
    deferNow("compiled launch needs policy validation");
  return mode;
}

export function compileLaunch(
  input: LaunchInput,
  header: string[],
  selfReview: string,
  now: Date,
): Compiled | DispatchResult {
  const { spec, r, assets, fields, env, options, specAbs } = input;
  const ref = options.ref ?? input.phaseRef ?? input.slug;
  if (!["t3", "codex"].includes(r.harness)) deferNow("compiled text harness needs Python");
  if ((env.env?.T3CODE_THREAD_ID ?? "") !== "" || (env.env?.CODEX_THREAD_ID ?? "") !== "")
    deferNow("compiled launch needs coordinator identity");
  const aliases = repoAliases(assets);
  const repo = launchRepo(input, assets);
  const fail = (message: string) =>
    options.printBrief === true
      ? handled(1, [], [action(message)])
      : failedLaunch(specAbs, r.harness, message);
  if (repo === undefined || repo === "")
    return fail("set Repo-name in repository policy before compiling a dispatch brief");
  const file = selectionLedger(env, ref, options.ledger);
  const publishMode = publicationMode(fields, spec.role);
  const keys = ["Implement", "Review", "PR", "Land", "Evidence", "Checkpoints", "Verification"];
  const policy = Object.fromEntries([...fields].filter(([key]) => keys.includes(key)));
  const acks = fields.get("Report-acks");
  const evidence =
    spec.role === "reviewer"
      ? reviewEvidence({ ...input, repo, ref, cliRef: options.ref, aliases, file })
      : { review: null };
  if ("error" in evidence) return fail(evidence.error);
  const request = {
    mode: "compile",
    text: spec.briefText,
    role: spec.role,
    header,
    harness: r.harness,
    waitTable: waitTable(),
    selection: r.ref,
    acks:
      acks === "true" || acks === "false"
        ? acks === "true"
        : preference(assets, "report_acks") === true,
    ref,
    phase: options.phase,
    reviewRequired: true,
    selfReview,
    policy,
    publishMode,
    review: evidence.review,
  };
  const result = briefStream(JSON.stringify(request), {
    paths: options.paths,
    ledger: { file, repo, aliases, nowMs: now.getTime() },
  });
  if ("error" in result) return fail(result.error);
  if (!("brief" in result)) deferNow("compiled launch needs a brief");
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
