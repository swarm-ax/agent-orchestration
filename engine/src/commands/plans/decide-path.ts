import { basename, resolve } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent, planTarget } from "../shared/sandbox.ts";
import { locateNamed, plainName, type PlansEnv } from "./plan-file.ts";

const PRINTED = pythonRegex(String.raw`^[\x20-\x7e]+\Z`);

/**
 * Resolves a plan argument for `decide`, honoring `--plans-dir` for bare slugs that are absent
 * from `env.cwd`. Non-plain plan names return `undefined` (matching `locateNamed`).
 */
export function locateDecidePlan(
  env: PlansEnv,
  name: string,
  plansDir: string | undefined,
): string | undefined {
  if (plansDir === undefined) return locateNamed(env, name);
  if (!plainName(name)) return undefined;
  const here = resolve(env.cwd, name);
  const target =
    name.includes("/") || !isAbsent(here)
      ? here
      : resolve(env.cwd, plansDir, name.endsWith(".md") ? name : `${name}.md`);
  const path = planTarget(target);
  if (path === undefined) return undefined;
  if (!PRINTED.test(path)) deferNow("plan path needs Python");
  if (basename(path) === ".md") deferNow("a plan file named .md has no slug");
  return path;
}
