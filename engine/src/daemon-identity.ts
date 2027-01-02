import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import { buildStamp } from "./build-stamp.ts";
import { skillFile } from "./skill-dir.ts";

export type Identity = {
  engine_root: string;
  engine_id: string;
  scripts_id: string;
  engine_version: string;
};

export const runtimePath = (path: string): string => join(dirname(path), "orchd.runtime.json");

export function directoryId(path: string): string {
  const stat = statSync(path, { bigint: true });
  return `${stat.dev}:${stat.ino}`;
}

export function parseSkillVersion(path: string): string | undefined {
  try {
    const value = readFileSync(path, "utf8").split('version: "')[1]?.split('"')[0];
    return value !== undefined && value !== "" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The literal that names this build, also present in the bundle's own bytes; "" when unstamped. */
export function buildId(): string {
  const { sourceHash, sourceTree, engineVersion } = buildStamp();
  return [sourceHash, sourceTree, engineVersion].find((value) => value !== "") ?? "";
}

/** Real path + dev/ino/size/mtimeNs: no ctime, so a chmod keeps it. Throws for an unreadable path. */
export function fileId(path: string): string {
  const real = realpathSync(path);
  const stat = statSync(real, { bigint: true });
  return `${real}\0${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
}

/** The effective SKILL.md, its real folder and its identity, with "" for what cannot be read. */
export function skillState(): string {
  const path = skillFile("SKILL.md");
  const read = (get: () => string): string => {
    try {
      return get();
    } catch {
      return "";
    }
  };
  return [path, read(() => realpathSync(dirname(path))), read(() => fileId(path))].join("\n");
}

let skillLoaded: string | undefined;
/** `skillState` from just before this process first read the skill. */
export const loadedSkill = (): string => (skillLoaded ??= skillState());

function bundledIdentity(fallbackRoot: string, stampId: string, engineVersion: string): Identity {
  loadedSkill();
  const skillMd = skillFile("SKILL.md");
  const skillDir = dirname(skillMd);
  const scriptsDir = join(skillDir, "scripts");
  const hasSkillDir = existsSync(skillDir);
  const engine_root = hasSkillDir ? realpathSync(skillDir) : fallbackRoot;
  const scripts_id = existsSync(scriptsDir)
    ? directoryId(scriptsDir)
    : hasSkillDir
      ? directoryId(skillDir)
      : stampId;
  const engine_version =
    parseSkillVersion(skillMd) ?? (engineVersion !== "" ? engineVersion : stampId.slice(0, 12));
  return { engine_root, engine_id: stampId, scripts_id, engine_version };
}

function checkoutFromRealRoot(engine_root: string, requireScripts: boolean): Identity {
  const scriptsRoot = join(engine_root, "../skills/agent-orchestration/scripts");
  const engine_version = parseSkillVersion(join(scriptsRoot, "../SKILL.md"));
  if (engine_version === undefined) throw new Error("Missing engine version");
  return {
    engine_root,
    engine_id: directoryId(engine_root),
    scripts_id: directoryId(
      requireScripts || existsSync(scriptsRoot) ? scriptsRoot : dirname(scriptsRoot),
    ),
    engine_version,
  };
}

export function checkoutIdentity(
  root: string,
  requireScripts = true,
  forceBundled = false,
): Identity {
  const stamp = buildStamp();
  const id = buildId();
  if (forceBundled && id !== "") {
    return bundledIdentity(root, id, stamp.engineVersion);
  }
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch (error) {
    if (id !== "") return bundledIdentity(root, id, stamp.engineVersion);
    throw error;
  }
  // Only a stamped build can be a bundle; without a stamp, leave the single version read below.
  if (
    id !== "" &&
    !existsSync(join(realRoot, "src", "cli.ts")) &&
    parseSkillVersion(join(realRoot, "../skills/agent-orchestration/SKILL.md")) === undefined
  ) {
    return bundledIdentity(realRoot, id, stamp.engineVersion);
  }
  return checkoutFromRealRoot(realRoot, requireScripts);
}
