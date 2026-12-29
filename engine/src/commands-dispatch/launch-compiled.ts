import { readFileSync } from "node:fs";

import { briefMatchPaths, launchBriefPaths } from "../brief-paths.ts";
import { briefStream } from "../brief.ts";
import { aliasRepo, repoAliases } from "../commands/landing/identity.ts";
import { logCheckoutRepo } from "../commands/ledger/log-repo.ts";
import { preference, type YamlMap } from "../core/entry.ts";
import { skillFile } from "../skill-dir.ts";
import {
  receipt,
  selectionLedger,
  failedLaunch,
  type Compiled,
  type Offer,
} from "./launch-receipt.ts";
import type { ParsedLaunchSpec } from "./launch-spec.ts";
import { deferNow, type DispatchEnv, type DispatchResult } from "./result.ts";
export type { Compiled };
export type BriefOptions = {
  paths: readonly string[];
  phase?: string | undefined;
  ref?: string | undefined;
};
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
  repoDir: string;
  env: DispatchEnv;
  options: BriefOptions;
  specAbs: string;
};

export function compileLaunch(
  input: LaunchInput,
  header: string[],
  selfReview: string,
  now: Date,
): Compiled | DispatchResult {
  const { spec, r, assets, fields, repoDir, env, options, specAbs } = input;
  const ref = options.ref ?? input.slug;
  if (!["t3", "codex"].includes(r.harness)) deferNow("compiled text harness needs Python");
  if ((env.env?.T3CODE_THREAD_ID ?? "") !== "" || (env.env?.CODEX_THREAD_ID ?? "") !== "")
    deferNow("compiled launch needs coordinator identity");
  const paths = launchBriefPaths(options.paths);
  try {
    briefMatchPaths(paths);
  } catch {
    deferNow("compiled launch needs Python path diagnostics");
  }
  const aliases = repoAliases(assets);
  const repo = logCheckoutRepo(
    { cwd: repoDir, env: env.env ?? {} },
    (name) => aliasRepo(name, aliases) ?? name,
  );
  const fail = (message: string) => failedLaunch(specAbs, r.harness, message);
  if (repo === undefined || repo === "")
    return fail("set Repo-name in repository policy before compiling a dispatch brief");
  const file = selectionLedger(env, ref);
  const publishMode = fields.get("Publish-mode");
  if (
    fields.has("Review-options") ||
    (publishMode !== undefined &&
      !["ready+hold", "draft+hold", "queue-on-publish"].includes(publishMode))
  )
    deferNow("compiled launch needs policy validation");
  const keys = ["Implement", "Review", "PR", "Land", "Evidence", "Checkpoints", "Verification"];
  const policy = Object.fromEntries([...fields].filter(([key]) => keys.includes(key)));
  const request = {
    mode: "compile",
    text: spec.briefText,
    role: spec.role,
    header,
    harness: r.harness,
    waitTable: waitTable(),
    selection: r.ref,
    acks: fields.has("Report-acks")
      ? fields.get("Report-acks") === "true"
      : preference(assets, "report_acks") === true,
    ref,
    phase: options.phase,
    reviewRequired: true,
    selfReview,
    policy,
    publishMode,
  };
  const result = briefStream(JSON.stringify(request), {
    paths: options.paths,
    ledger: { file, repo, aliases, nowMs: now.getTime() },
  });
  if ("error" in result) return fail(result.error);
  if (!("brief" in result)) deferNow("compiled launch needs a brief");
  return {
    message: result.brief,
    record: receipt(r, spec, repo, ref, paths, result.brief_sha, now, env, file, specAbs),
  };
}
