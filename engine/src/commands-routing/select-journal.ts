import { lstatSync } from "node:fs";
import { join } from "node:path";

import { textOf } from "../commands/ops/files.ts";
import { createReadJournal, watchPlainGit, type ReadJournal } from "../commands/review/entry-e1.ts";
import { detectDiscoveryHarness, discoveryCachePath } from "../host/discovery.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

function cacheFile(env: RoutingEnv["env"], cwd: string): string[] {
  const h = detectDiscoveryHarness(env);
  if (h === undefined && (env.AO_DISCOVERY_FILE ?? "").trim() === "") return [];

  return [
    discoveryCachePath({
      harness: h ?? "harness",
      environmentId: env.T3_ENVIRONMENT_ID,
      env,
      cwd,
    }),
  ];
}

export function selectJournal(
  env: RoutingEnv,
  extra: readonly string[],
): { journal: ReadJournal; read: (file: string, max: number) => string | undefined } {
  const journal = createReadJournal();
  for (const path of [...cacheFile(env.env, env.cwd), ...extra]) journal.readFile(path);
  const read = (file: string, max: number) => {
    const entry = journal.readFile(file);
    if (entry.kind === "absent") return undefined;
    if (entry.kind !== "file") return deferNow("dangling input");
    return textOf(entry.bytes, max) ?? deferNow("file needs Python");
  };
  return { journal, read };
}

export function watchSelectCheckouts(
  journal: ReadJournal,
  roots: readonly string[],
  env: RoutingEnv,
): void {
  for (const root of new Set(roots)) {
    for (const file of ["AGENTS.md", ".agents/orchestration.md"])
      journal.readFile(join(root, file));
    if (lstatSync(join(root, ".git"), { throwIfNoEntry: false }) === undefined) {
      journal.addCheck(() => false);
    } else watchPlainGit(journal, root, env.env, { mode: "refs" });
  }
}
