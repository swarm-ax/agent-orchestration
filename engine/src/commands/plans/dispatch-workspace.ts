import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";

import { preference } from "../../core/assets.ts";
import { openAssets } from "../../host/assets.ts";
import { git } from "../ledger/log-repo.ts";
import { hasForgeRemote } from "../review/round-ref.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";
import * as m from "./dispatch-context.ts";
import { planRepo, forgeRepo } from "./plan-fields.ts";

const REF = m.pythonRegex(String.raw`^(?:([A-Za-z0-9_-]+/[A-Za-z0-9_.-]+)?#[0-9]+|-)?\Z`);
export function workspace(env: m.PlansEnv, repo: string | undefined): string[] {
  if (repo === undefined)
    return ["note: target repository unknown; add owner/repo to the ref or Repo: to the plan"];
  if (
    !repo.startsWith("github.com/") ||
    forgeRepo(repo.slice(11)) === undefined ||
    !hasForgeRemote((args) => git({ cwd: env.repoRoot, env: env.env }, args), repo)
  )
    return deferNow("dispatch workspace needs Python");
  return [];
}

export function destination(t: m.Target): string | undefined {
  const { env, host, plan, layout, row } = t;
  const ref = m.cellOf(row, layout.columns, "ref");
  const match = REF.exec(ref) ?? deferNow("dispatch ref needs Python");
  const named =
    match[1] === undefined
      ? undefined
      : (forgeRepo(match[1]) ?? deferNow("dispatch ref needs Python"));
  const overlap = host.assets ? preference(openAssets(env).raw, "plans.overlap") : undefined;
  if (overlap !== undefined && overlap !== "off" && overlap !== "advisory" && overlap !== "hold")
    deferNow("dispatch overlap needs Python");
  if (
    overlap !== "off" &&
    ref.includes("#") &&
    (named !== undefined || planRepo(plan, undefined) !== undefined)
  ) {
    const dir = join(dirname(env.assetsPath), "plans");
    if (
      layout.rows.some((r) => {
        if (r === row) return false;
        const other = m.cellOf(r, layout.columns, "ref");
        if (!REF.test(other)) return true;
        return other.includes("#") && Number(other.split("#")[1]) === Number(ref.split("#")[1]);
      }) ||
      (!isAbsent(dir) &&
        readdirSync(dir).some((n) => n.endsWith(".md") && join(dir, n) !== plan.path))
    )
      deferNow("dispatch overlap needs Python");
  }
  const repo = named ?? planRepo(plan, host.defaultRepo);
  return repo === undefined ? undefined : "github.com/" + repo;
}
