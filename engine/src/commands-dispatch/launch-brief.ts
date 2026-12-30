// `launch SPEC --print-brief` up to the model resolution: the spec problems and the two brief
// refusals. It writes nothing. Compiling the brief needs the selected model, so a spec with
// `brief_inputs` defers.
import { lstatSync } from "node:fs";
import { resolve } from "node:path";

import { loadCatalog } from "../reviewer-selection/entry.ts";
import { skillFile } from "../skill-dir.ts";
import { readLaunchSpec } from "./launch-spec.ts";
import {
  action,
  deferKeepingReason,
  deferNow,
  type DispatchEnv,
  type DispatchResult,
  handled,
} from "./result.ts";

function absent(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

export function missingSpecFile(spec: string, base: string, env: DispatchEnv): boolean {
  if (
    ![spec, `${base}.payload.json`, `${base}.payload.txt`].every((p) => absent(resolve(env.cwd, p)))
  )
    return false;
  try {
    loadCatalog(skillFile("catalog.yaml"), env.assetsPath);
  } catch {
    return false;
  }
  return true;
}

// Python prints all of this to stderr under `--print-brief`: stdout carries only the brief.
export function printBrief(
  spec: string,
  harness: string | undefined,
  env: DispatchEnv,
): DispatchResult {
  let catalog;
  try {
    catalog = loadCatalog(skillFile("catalog.yaml"), env.assetsPath);
  } catch (error) {
    return deferKeepingReason(error, "the catalog needs Python");
  }
  const read = readLaunchSpec(spec, env.cwd, catalog);
  if ("errors" in read) {
    const shown = read.errors.map((error) => `error: ${error}`);
    // `CAP`; `--full` never reaches here.
    if (shown.length > 10)
      shown.splice(10, Infinity, `… ${shown.length - 10} more (rerun with --full)`);
    const total = `error: ${read.errors.length} problem(s); action: fix ${spec} and rerun launch`;
    return handled(1, [], [...shown, total]);
  }
  const unnamed = (harness ?? read.harness) === "";
  if (!unnamed && read.compiled) return deferNow("a compiled brief needs model resolution");
  const fix = unnamed
    ? "pass --harness NAME or set harness in SPEC to select the child's wait guidance"
    : "set brief_inputs in SPEC before using --print-brief or --run-id";
  return handled(1, [], [action(fix)]);
}
