import { resolve } from "node:path";

import { selectJournal } from "../../commands-routing/select-journal.ts";
import type { YamlMap } from "../../core/yaml.ts";
import { loadCatalog } from "../../reviewer-selection/entry.ts";
import { skillFile } from "../../skill-dir.ts";
import { pendingReadyFollowups } from "../assets/pending-followups.ts";
import type { PlansEnv } from "./plan-file.ts";
import { holdHost } from "./read-host.ts";

export type PauseInput = { home: string; due: YamlMap[] };

export function pauseHost(env: PlansEnv, command: "pause" | "resume"): PauseInput {
  const assets = holdHost(env, false);
  if (command === "resume" || assets?.followups !== true) return { home: env.home, due: [] };
  const { read } = selectJournal();
  const catalog = loadCatalog(skillFile("catalog.yaml"), resolve(env.cwd, env.assetsPath), (file) =>
    read(file, 1 << 20),
  );
  const now = new Date();
  const due = pendingReadyFollowups(
    catalog,
    assets.raw,
    { ms: now.getTime(), offsetMinutes: -now.getTimezoneOffset() },
    (id) => assets.canonicalProvider(id),
  );
  return { home: env.home, due };
}
