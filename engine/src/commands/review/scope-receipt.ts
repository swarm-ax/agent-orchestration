import { dirname, join, resolve } from "node:path";

import { assetsPath, preference, type GitResult } from "../../core/entry.ts";
import { family, loadCatalog, resolveImplementer } from "../../reviewer-selection/entry.ts";
import { repoAliases } from "../landing/identity.ts";
import { reviewCheckoutRepo } from "../ledger/log-repo.ts";
import type { CommandResult } from "../shared/result.ts";
import * as h from "./node-round-helpers.ts";
import { catalogFile, parsePme } from "./review-identity.ts";
import { recordScope } from "./scope-store.ts";
import { receiptSubject } from "./scope-subject.ts";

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
  git: (args: string[]) => GitResult,
  range: { base: string; head: string },
  lines: string[],
): CommandResult {
  if (a.head === null) {
    const status = git(["status", "--porcelain=v1", "--untracked-files=no"]);
    if (status.code !== 0 || status.text !== "")
      return fail("record the implementation receipt from a clean tracked tree");
  }
  try {
    const ap = assets(a, ctx);
    const parsed = parsePme(a.author);
    const catalog = loadCatalog(resolve(ctx.cwd, catalogFile(a.catalog)), ap);
    const model = parsed && resolveImplementer(catalog, parsed[1]);
    const config = h.readAssetsFile(ap);
    const aliases = repoAliases(config.map);
    const repo = reviewCheckoutRepo({ cwd: root, env: ctx.env }, aliases);
    if (!model || !h.isStr(repo) || !h.isStr(a.ref) || !h.isStr(a.author_role))
      return fail(missing);
    const id = model.get("id");
    if (!h.isStr(id)) return defer("scope model id");
    const group = family(model);
    if (group === undefined)
      return fail(`set a non-empty family for ${id} in the catalog and rerun scope`);

    const where = { cwd: root, env: ctx.env };
    const subject = receiptSubject(a.ref, repo, where, (args) => git([...args]));
    if (subject === undefined) return defer("scope non-local ref");
    const row = {
      event: "implementation",
      repo,
      ref: subject.ref,
      base: range.base,
      head: range.head,
      role: a.author_role,
      provider: parsed[0],
      model: id,
      effort: parsed[2],
      family: group,
    };
    if (preference(config.map, "review.repo_transfers") !== undefined)
      return defer("scope repo transfers");
    const legacy = preference(config.map, "review.legacy_item_refs") !== undefined;
    if (legacy && subject.claim !== undefined) return defer("scope legacy item refs");
    const path = resolve(ctx.cwd, h.named(a.ledger) ?? join(dirname(ap), "ledger.jsonl"));
    return recordScope(path, config, ctx.env, row, a.now, lines, {
      subject,
      aliases,
      full: a.full === true,
      root: h.named(a.repo) ?? ".",
      // Python spells its own default through the scripts folder.
      catalog:
        h.named(a.catalog) ??
        `${catalogFile(null).slice(0, -"catalog.yaml".length)}scripts/../catalog.yaml`,
    });
  } catch {
    return defer("scope author configuration");
  }
}
