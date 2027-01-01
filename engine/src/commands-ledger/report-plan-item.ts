import { basename, join, relative, resolve } from "node:path";

import { findMatch, GENERATED_ID, ITEM_ID, missingItem } from "../commands/plans/item-meta.ts";
import { MODES } from "../commands/plans/item-threads.ts";
import { namesPlan } from "../commands/plans/plan-file.ts";
import { stateKind, type Layout } from "../commands/plans/table.ts";
import { expandUser } from "../commands/shared/paths.ts";
import { realPathOf } from "../commands/shared/sandbox.ts";
import { shellQuote } from "../supervision/text.ts";
import { deferNow, refuse } from "./types.ts";

type ItemEnv = {
  cwd: string;
  assetsPath: string;
  env: Readonly<Record<string, string | undefined>>;
};

function isPrintableAscii(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0x80) deferNow("non-ASCII text");
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

function itemActionPath(value: string, cwd: string): string {
  const rel = relative(cwd, value);
  return rel === "" ? "." : rel;
}

function itemAction(
  env: ItemEnv,
  path: string,
  selector: string,
  state: string,
  checkout: string | undefined,
): string {
  const home = env.env.HOME ?? "";
  const rawDefault = env.env.AGENT_ORCHESTRATION_ASSETS;
  const defaultAssets =
    rawDefault !== undefined && rawDefault !== ""
      ? rawDefault
      : join(home, ".config", "agent-orchestration", "assets.yaml");
  const options: string[] = [];
  const ap = resolve(env.cwd, env.assetsPath);
  if (realPathOf(ap) !== realPathOf(resolve(env.cwd, defaultAssets)))
    options.push("--assets", itemActionPath(ap, env.cwd));
  if (checkout !== undefined) {
    const expanded = expandUser(checkout, home);
    if (expanded === undefined) deferNow("checkout path needs Python");
    options.push("--repo", itemActionPath(resolve(env.cwd, expanded), env.cwd));
  }
  const file = basename(path);
  const slug = file.endsWith(".md") ? file.slice(0, -3) : file;
  const plansEnv = { ...env, home, repoRoot: env.cwd };
  const std =
    !MODES.has(slug) && !slug.startsWith("-") && namesPlan(plansEnv, env.assetsPath, slug, path);
  let target: string;
  if (std) {
    target = slug;
  } else {
    const rel = itemActionPath(path, env.cwd);
    target = basename(rel) === rel || rel.startsWith("-") ? `./${rel}` : rel;
  }
  const args = selector.startsWith("-")
    ? ["--state", state, ...options, "--", target, selector]
    : [target, selector, "--state", state, ...options];
  return "run orch.py item " + args.map(shellQuote).join(" ");
}

/** Resolve `--item`/`--state` against the plan layout; returns an action when an update is needed. */
export function resolveReportItemAction(
  env: ItemEnv,
  path: string,
  layout: Layout | undefined,
  prefixes: Parameters<typeof stateKind>[1],
  item: string,
  state: string,
  checkout: string | undefined,
): string | undefined {
  if (
    !isPrintableAscii(item) ||
    !isPrintableAscii(state) ||
    stateKind(state, prefixes) === undefined
  )
    return refuse("pass a single-line item and a valid configured state");
  const match = layout === undefined ? "missing" : findMatch(layout, item, undefined);
  if (match === "ambiguous") return refuse("use a unique item ID");
  if (match === "missing") {
    if (GENERATED_ID.test(item) || ITEM_ID.test(item)) {
      const msg = missingItem(item, path, env.env.HOME ?? "");
      return refuse(msg.startsWith("action: ") ? msg.slice(8) : msg);
    }
    return itemAction(env, path, item, state, checkout);
  }
  if (match.row.state !== state) return itemAction(env, path, match.row.id, state, checkout);
  return undefined;
}
