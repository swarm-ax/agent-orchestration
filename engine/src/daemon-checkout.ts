import { existsSync } from "node:fs";
import type { Socket } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { checkoutIdentity, remote as send } from "./daemon-client.ts";
import { isCheckoutRoot, selfEntry } from "./self-entry.ts";
import { skillFile } from "./skill-dir.ts";

const candidateRoot = fileURLToPath(new URL("../", import.meta.url));
const bundled = selfEntry().endsWith(".mjs") || !isCheckoutRoot(candidateRoot);
const identity = checkoutIdentity(candidateRoot, false, bundled);
export const engineRoot = identity.engine_root;
export const engineId = identity.engine_id;
const skillRoot = bundled
  ? dirname(skillFile("SKILL.md"))
  : join(engineRoot, "../skills/agent-orchestration");
export const scriptsRoot = join(skillRoot, "scripts");
export const scriptsPath = existsSync(scriptsRoot) ? scriptsRoot : skillRoot;
export const scriptsId = identity.scripts_id;
export const engineVersion = identity.engine_version;

export {
  deadlineMs,
  directoryId,
  runtimePath,
  singleLine,
  socketPath,
  validReply,
} from "./daemon-client.ts";

export function remote(
  raw: string,
  connect?: (path: string) => Socket,
  timeout?: number,
): Promise<string | undefined> {
  return send(raw, identity, connect, timeout);
}
