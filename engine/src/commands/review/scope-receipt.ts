import { dirname, join, resolve } from "node:path";

import { assetsPath, preference } from "../../core/entry.ts";
import { family, loadTextCatalog, resolveImplementer } from "../../reviewer-selection/entry.ts";
import { aliasRepo, repoAliases } from "../landing/identity.ts";
import { reviewCheckoutRepo } from "../ledger/log-repo.ts";
import * as h from "./node-round-helpers.ts";
import type { Git } from "./refs.ts";
import { catalogFile, parsePme } from "./review-identity.ts";
import { scopeAdmission } from "./scope-admission.ts";
import { recordScope } from "./scope-store.ts";

type Context = { cwd: string; home?: string | undefined; env: h.Env };
const assets = (a: h.Row, ctx: Context) =>
  resolve(ctx.cwd, h.named(a.assets) ?? assetsPath(ctx.env, ctx.home ?? ctx.env.HOME ?? ""));
const defer = (reason: string) => ({ status: "defer" as const, reason });

const fail = (message: string) => ({
  status: "handled" as const,
  exitCode: 1,
  stdout: `action: ${message}\n`,
  stderr: "",
});
const missing =
  "pass --ref, --author P:M@E and --author-role from the effective author of the committed range";

export function scopeReceipt(
  a: h.Row,
  ctx: Context,
  root: string,
  git: Git,
  range: { base: string; head: string },
  lines: string[],
  argv?: readonly string[],
): ReturnType<typeof recordScope> {
  if (a.head === null) {
    const status = git(["status", "--porcelain=v1", "--untracked-files=no"]);
    if (status.code !== 0 || status.text !== "")
      return fail("record the implementation receipt from a clean tracked tree");
  }
  try {
    const ap = assets(a, ctx);
    const config = h.readAssetsFile(ap);
    const admission = scopeAdmission(root, ap, config.text);
    const parsed = parsePme(a.author);
    const catalogPath = catalogFile(a.catalog, ctx.env);
    const catalog = loadTextCatalog(resolve(ctx.cwd, catalogPath), ap);
    const model = parsed && resolveImplementer(catalog, parsed[1]);
    const aliases = repoAliases(config.map);
    const repo = reviewCheckoutRepo({ cwd: root, env: ctx.env }, aliases);
    if (!model || !h.isStr(repo) || !h.isStr(a.ref) || !h.isStr(a.author_role))
      return fail(missing);
    const id = model.get("id");
    // resolveImplementer indexes only nonempty text IDs.
    if (!h.isStr(id)) return fail(missing);
    const group = family(model);
    if (group === undefined)
      return fail(`set a non-empty family for ${id} in the catalog and rerun scope`);

    const row = {
      event: "implementation",
      repo,
      ref: a.ref,
      base: range.base,
      head: range.head,
      role: a.author_role,
      provider: parsed[0],
      model: id,
      effort: parsed[2],
      family: group,
    };
    const transfers = preference(config.map, "review.repo_transfers");
    if (transfers !== undefined && (!(transfers instanceof Map) || transfers.size > 0))
      return defer("scope repo transfers");
    const overlays = config.map.get("harnesses");
    if (
      overlays instanceof Map &&
      [...overlays.values()].some(
        (overlay) =>
          overlay instanceof Map && preference(overlay, "review.repo_transfers") !== undefined,
      )
    )
      return defer("scope repo transfers");
    const ledgerArg = h.named(a.ledger) ?? join(dirname(ap), "ledger.jsonl");
    const path = resolve(ctx.cwd, ledgerArg);
    const catalogArg = h.named(a.catalog) ?? `${dirname(catalogPath)}/scripts/../catalog.yaml`;
    return recordScope(path, config, { cwd: root, env: ctx.env }, row, a.now, lines, undefined, {
      admission,
      git,
      full: a.full === true,
      canonRepo: (raw) => aliasRepo(raw, aliases),
      argv,
      ledgerArg,
      catalogArg,
      currentHarness: h.named(a.current_harness),
    });
  } catch {
    return defer("scope author configuration");
  }
}
