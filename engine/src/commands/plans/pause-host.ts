import { resolve } from "node:path";

import { selectJournal } from "../../commands-routing/select-journal.ts";
import type { YamlMap } from "../../core/yaml.ts";
import { loadCatalog } from "../../reviewer-selection/entry.ts";
import { skillFile } from "../../skill-dir.ts";
import { pendingReadyFollowups } from "../assets/pending-followups.ts";
import type { Flags } from "../shared/argv.ts";
import { parseNow } from "./item-meta.ts";
import type { PlansEnv } from "./plan-file.ts";
import { holdHost } from "./read-host.ts";

export type PauseInput = { home: string; due: YamlMap[]; full: boolean };

export function pauseHost(env: PlansEnv, command: "pause" | "resume", flags: Flags): PauseInput {
  const assets = holdHost(env, false);
  const full = flags.has("--full");
  if (command === "resume" || assets?.followups !== true) return { home: env.home, full, due: [] };
  const { read } = selectJournal();
  const catalog = loadCatalog(skillFile("catalog.yaml"), resolve(env.cwd, env.assetsPath), (file) =>
    read(file, 1 << 20),
  );
  const { local, micro } = parseNow(flags.get("--now"), env);
  const offset = local.slice(-6);
  const minutes = Number(offset.slice(1, 3)) * 60 + Number(offset.slice(4));
  const due = pendingReadyFollowups(
    catalog,
    assets.raw,
    { ms: Date.parse(micro), offsetMinutes: offset.startsWith("-") ? -minutes : minutes },
    (id) => assets.canonicalProvider(id),
  );
  return { home: env.home, due, full };
}
