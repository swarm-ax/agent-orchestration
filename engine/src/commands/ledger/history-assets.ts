// What `history` takes from assets.yaml: the pending follow-ups, and only from a file whose
// providers `_provider_choice_errors` cannot warn about.
import { dirname, join } from "node:path";

import { gitEnv, type YamlMap } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { plainPool } from "../ops/check-data.ts";
import { fromCwd } from "../ops/files.ts";
import { checkoutRoot, readPolicy } from "../selection/io.ts";
import { deferNow } from "../shared/result.ts";
import { logAssets, type LogAssets } from "./log-assets.ts";

/**
 * The YAML reader folds `2.0` into 2, which Python keeps a float and warns about: a provider limit
 * must be written as plain digits.
 */
const ODD_LIMIT = pythonRegex(
  String.raw`(?:max_concurrent|tpm_limit)(?!["']?[ \t]*:[ \t]*[0-9]+[ \t]*(?=[#,}\r\n]|$))`,
);

export type HistoryAssets = { folder: string; followups: { ref: string; kind: string }[] };

function followupsOf(assets: YamlMap): HistoryAssets["followups"] {
  const list = assets.get("followups") ?? [];
  if (!Array.isArray(list)) return deferNow("followups need Python");
  return list.flatMap((entry): HistoryAssets["followups"] => {
    if (!(entry instanceof Map)) return [];
    const ref = entry.get("ref");
    if (ref === undefined || ref === null) return [];
    if (typeof ref !== "string") return deferNow("followup ref needs Python's str()");
    const kind = entry.has("kind") ? entry.get("kind") : "review";
    if (typeof kind !== "string") return deferNow("followup kind needs Python");
    return [{ ref: cleanRef(ref) ?? "item", kind }];
  });
}

/**
 * assets.yaml, only in the shapes that change nothing but the pending follow-ups. `guard` sees every
 * file this opens before it is opened, and throws to leave it closed.
 */
export function historyAssets(
  cwd: string,
  given: string,
  env: Readonly<Record<string, string | undefined>>,
  guard: (file: string) => void = () => {},
): HistoryAssets & Pick<LogAssets, "assets" | "rotateAt"> {
  if (given.endsWith("/") || given.split("/").includes("..")) deferNow("assets path needs Python");
  guard(fromCwd(cwd, given));
  const { path, assets, text, rotateAt } = logAssets(cwd, given, env);
  if (assets.has("harnesses")) deferNow("harness overlays need Python");
  // Any provider Python could warn about, before the listing or a refusal, is Python's.
  const pools = assets.get("providers") ?? [];
  if (!Array.isArray(pools) || !pools.every(plainPool) || ODD_LIMIT.test(text))
    deferNow("provider validation may warn");
  // Python holds the listing when the checkout's repository policy cannot be read. Its Git gets
  // the whole environment: a `GIT_*` variable the engine drops can move the checkout root.
  const passed = gitEnv(env);
  if (Object.keys(env).some((name) => name.startsWith("GIT_") && !(name in passed)))
    deferNow("GIT_* variables need Python");
  const root = checkoutRoot(cwd, env);
  for (const file of [".agents/orchestration.md", "AGENTS.md"]) guard(join(root, file));
  const { errors } = readPolicy(root, () => [], true);
  if (errors.some((error) => error.startsWith("cannot read ")))
    deferNow("repository policy is unreadable");
  return { folder: dirname(path), followups: followupsOf(assets), assets, rotateAt };
}
