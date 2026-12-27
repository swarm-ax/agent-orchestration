import { cpSync, rmSync } from "node:fs";
import type { TestContext } from "node:test";

import { isolate } from "../daemon-fixture.ts";

export function isolatedTs(t: TestContext): ReturnType<typeof isolate> {
  const fixture = isolate(t);
  const { dir } = fixture;
  cpSync("contracts", dir + "/engine/contracts", { recursive: true });
  rmSync(dir + "/engine/bridge.py");
  rmSync(dir + "/skills/agent-orchestration/scripts", { recursive: true });
  process.env = {
    HOME: dir,
    AGENT_ORCHESTRATION_ASSETS: dir + "/assets.yaml",
    XDG_RUNTIME_DIR: dir,
    PATH: dir,
    LANG: "C.UTF-8",
    AO_DAEMON_BACKEND: "ts",
    AO_ENGINE: "ts",
    AO_LANE2_MAX_WORKERS: "1",
  };
  return fixture;
}
