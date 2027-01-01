// O18-2: author scope and updated-range command builders for post_cap_fix_review=once.
import { resolve } from "node:path";

import { assetsPath, spawnUtf8Exec } from "../../core/entry.ts";
import * as models from "../../reviewer-selection/entry.ts";
import { invalid } from "../landing/cap-reservations.ts";
import { aliasRepo, landCheckCommand, optStr, orchCommand } from "../landing/entry.ts";
import { stampToNow } from "../ledger/clock.ts";
import { remergeEmpty } from "./merge-chain.ts";
import * as rev from "./node-round-adapters.ts";
import { committedScopeCommand } from "./round-commands.ts";

export type Env = Readonly<Record<string, string | undefined>>;
export type Authors = { readonly names: Set<unknown>; readonly primary: string };
export interface CorrectionContext {
  readonly a: rev.Row;
  readonly root: string;
  readonly repo: string;
  readonly path: string;
  readonly now: string;
  readonly aliases: ReadonlyMap<string, string>;
  readonly assets: rev.RoundAssets;
  readonly env: Env;
  readonly cwd?: string;
  readonly shadowMatch?: ((row: rev.Row, admitted: boolean, reader: string) => boolean) | undefined;
  readonly initialTarget?: rev.RoundTarget;
}

export const FILES = ["assets", "catalog", "ledger"];
const AUTH_ROLES = ["implementer", "orchestrator"];
export const AUTH_EVENTS = ["implementation", "review-round", "select", "complete", "self-review"];
const USED_EVENTS = ["select-receipt", "dispatch-check", "select"];
const GIT_FLAGS = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];
const GIT_ENV = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_ALLOW_PROTOCOL: "",
  GIT_NO_LAZY_FETCH: "1",
  GIT_OPTIONAL_LOCKS: "0",
};

export const isStr = (v: unknown): v is string => typeof v === "string" && v !== "";
export function defer(why: string): never {
  throw new rev.Defer(why);
}

export function capCmd(
  a: rev.Row,
  ref: string,
  repo: string,
  root: string,
  ...extra: string[]
): string {
  const args = ["--cap", "--ref", ref];
  if (repo !== "") args.push("--repo-name", repo);
  if (root !== "") args.push("--repo-dir", root);
  for (const arg of extra) args.push(arg);
  return orchCommand(a, "review-round", args, FILES);
}

/** Git reads only the objects that are present: no transport, so a partial clone never grows. */
export const localEnv = (env: Env): Env => ({ ...env, ...GIT_ENV });

export function makeCorrectionGit(dir: string, env: Env): rev.Git {
  const merged = localEnv(env);
  const base = rev.reviewGit(spawnUtf8Exec, {
    cwd: dir,
    env: merged,
    keepEnv: Object.keys(merged),
  });
  return (args, input) => base([...GIT_FLAGS, ...args], input);
}

export function resolveCatalogPaths(ctx: CorrectionContext): { ap: string; catPath: string } {
  const cwd = ctx.cwd ?? ctx.root;
  const raw = isStr(ctx.a.assets) ? ctx.a.assets : assetsPath(ctx.env, ctx.env.HOME ?? "");
  return { ap: resolve(cwd, raw), catPath: resolve(cwd, rev.catalogFile(ctx.a.catalog)) };
}

function readCommits(git: rev.Git, root: string, base: unknown, head: unknown) {
  if (!isStr(base) || !isStr(head) || !rev.isCommitSha(base) || !rev.isCommitSha(head))
    return defer("cap author range");
  const args = ["--no-replace-objects", "rev-list", "--reverse", "--parents", `${base}..${head}`];
  const res = git([...args, "--"]);
  if (res.code !== 0) {
    const fetch = ["git", "-C", root, "fetch", "--all"].map(rev.shellQuote).join(" ");
    return invalid(`restore the review history with ${fetch}`);
  }
  const map = new Map<string, readonly string[]>();
  for (const line of res.stdout.split("\n")) {
    const parts = line.trim().split(" ").filter(Boolean);
    if (parts.length > 0) map.set(parts[0] as string, parts.slice(1));
  }
  return map;
}

const isAuthored = ({ event, role }: rev.Row): boolean =>
  event === "implementation" ||
  event === "self-review" ||
  ((event === "select" || event === "complete") &&
    AUTH_ROLES.includes(String(rev.entryRole({ role }))));

function* authorRows(
  ctx: CorrectionContext,
  ref: string,
  contains: (anchor: unknown) => boolean,
): Iterable<rev.Row> {
  const refKey = rev.capRefKey(ref);
  for (const [, raw] of rev.reviewEntries(ctx.path, { events: AUTH_EVENTS, strict: true })) {
    const match =
      aliasRepo(raw.get("repo"), ctx.aliases) === ctx.repo &&
      rev.capRefKey(raw.get("ref")) === refKey;
    const row = rev.reviewRow(raw, { allowFloat: true });
    if ((ctx.shadowMatch?.(row, match, "scope") ?? match) && contains(row.head)) yield row;
  }
}

type AuthorRows = (contains: (anchor: unknown) => boolean) => Iterable<rev.Row>;

function intermediateCommits(
  git: rev.Git,
  root: string,
  rows: AuthorRows,
  names: Set<unknown>,
  ranges: Set<string>,
) {
  const intermediate = new Set<string>();
  for (const row of rows(() => true)) {
    if (
      row.event !== "review-round" ||
      row.full_rebase !== true ||
      (row.cap_decision !== "land" && row.cap_decision !== "close-and-redesign")
    )
      continue;
    names.add(row.implementer);
    const { base: b, head: h } = row;
    if (
      !isStr(b) ||
      !isStr(h) ||
      !rev.isCommitSha(b) ||
      !rev.isCommitSha(h) ||
      ranges.has(b + "." + h)
    )
      continue;
    ranges.add(b + "." + h);
    for (const sha of readCommits(git, root, b, h).keys()) intermediate.add(sha);
  }
  return intermediate;
}

export function collectAuthors(
  ctx: Pick<CorrectionContext, "root">,
  git: rev.Git,
  spend: rev.Row,
  base: string,
  head: string,
  rows: AuthorRows,
  scope?: { ctx: CorrectionContext; ref: string; includeRebases: boolean },
): Authors {
  const original = readCommits(git, ctx.root, spend.base, spend.head);
  const current = readCommits(git, ctx.root, base, head);
  const names = new Set<unknown>([spend.implementer]);
  const scoped = new Map<string, rev.Row[]>();
  const intermediate =
    scope?.includeRebases === true
      ? intermediateCommits(
          git,
          ctx.root,
          rows,
          names,
          new Set([String(spend.base) + "." + String(spend.head), base + "." + head]),
        )
      : new Set<string>();
  const contains = (anchor: unknown): boolean =>
    typeof anchor === "string" &&
    (original.has(anchor) || current.has(anchor) || intermediate.has(anchor));
  for (const row of rows(contains)) {
    const anchor = row.head;
    if (
      row.event === "implementation" &&
      rev.truthy(row.model) &&
      AUTH_ROLES.includes(String(row.role))
    ) {
      const k = JSON.stringify([row.base ?? null, anchor]);
      const bucket = scoped.get(k) ?? [];
      bucket.push(row);
      scoped.set(k, bucket);
    }
    if (row.event === "review-round") names.add(row.implementer);
    else if (isAuthored(row)) {
      names.add(row.model);
      names.add(rev.parsePme(row.effective)?.[1]);
    }
  }
  current.forEach((parents, sha) => {
    const mergeKey = JSON.stringify([parents[1], sha]);
    if (parents.length >= 2 && !original.has(sha) && !scoped.has(mergeKey)) {
      if (!scope) return defer("cap automatic merge");
      try {
        if (parents.length === 2 && remergeEmpty(git, ctx.root, sha, scope.ctx.env)) return;
      } catch (error) {
        if (!(error instanceof rev.PyValueError)) throw error;
      }
      return invalid(
        "run " + committedScopeCommand(scope.ctx.a, ctx.root, scope.ref, parents[1] as string, sha),
      );
    }
  });
  const matching = scoped.get(JSON.stringify([base, head])) ?? [];
  const first = matching[0];
  const evidence = (row: rev.Row): rev.Row =>
    Object.fromEntries(
      Object.entries(row).filter(([key]) => !["ref", "ref_identity", "ref_shadow"].includes(key)),
    );
  if (first !== undefined && matching.some((row) => !rev.pyEquals(evidence(row), evidence(first))))
    return invalid("reconcile conflicting scope author receipts for the current range");
  names.delete(undefined);
  names.delete(null);
  return { names, primary: String(first?.model ?? spend.implementer) };
}

export function correctionAuthors(
  ctx: CorrectionContext,
  git: rev.Git,
  ref: string,
  spend: rev.Row,
  base: string,
  head: string,
  includeRebases = false,
): Authors {
  return collectAuthors(ctx, git, spend, base, head, (contains) => authorRows(ctx, ref, contains), {
    ctx,
    ref,
    includeRebases,
  });
}

export function rangeImplementerFor(
  ctx: CorrectionContext,
  git: rev.Git,
  ref: string,
  spend: rev.Row,
  base: string,
  head: string,
): string {
  const { primary } = correctionAuthors(ctx, git, ref, spend, base, head);
  const { ap, catPath } = resolveCatalogPaths(ctx);
  const id = models.resolveImplementer(models.loadTextCatalog(catPath, ap), primary)?.get("id");
  return typeof id === "string" ? id : primary;
}

export function usableFamilies(
  ctx: CorrectionContext,
  catalog: models.Catalog,
  author: models.CatalogModel,
  bound: rev.Row,
): Set<string> | undefined {
  const available = models.discovery({
    available: ctx.a.available,
    reviewDiscovery: ctx.a.review_discovery,
  });
  if (available === undefined) return undefined;
  const { assets, offers, poolId } = models.reviewOffers(catalog, ctx.assets.map, available);
  const risk = isStr(bound.risk) ? bound.risk : "high";
  const floor = models.authorFloor(catalog, assets, author.get("id"), risk, bound.complexity);
  const usable = models.usableModels(catalog, assets, offers, stampToNow(ctx.now), floor, poolId);
  return new Set(models.families(usable));
}

function nextSelectionId(path: string, head: string): string {
  const used = new Set<string | undefined>();
  for (const [, row] of rev.reviewEntries(path, { events: USED_EVENTS, strict: true }))
    used.add(rev.runKey(row.get("run_id")));
  let n = 1;
  while (used.has(`review-${head}-${n}`)) n++;
  return `review-${head}-${n}`;
}

export function buildUpdatedRangeAction(
  ctx: CorrectionContext,
  git: rev.Git,
  ref: string,
  spend: rev.Row,
  base: unknown,
  head: unknown,
  selectionOnly: boolean,
): string {
  let impl: string;
  try {
    impl = rangeImplementerFor(ctx, git, ref, spend, String(base), String(head));
  } catch (error) {
    if (error instanceof rev.PyValueError) return error.message;
    throw error;
  }
  const [b, hd] = [String(base), String(head)];
  const rawRisk = optStr(ctx.a, "risk");
  const sel = nextSelectionId(ctx.path, hd);
  const rawRef = isStr(ctx.a.ref) ? ctx.a.ref : ref;
  const { setup, select, common } = correctionSelectionAction(ctx, rawRef, b, hd, impl, sel);
  if (selectionOnly) return `${setup}run ${select}`;
  const risk = isStr(rawRisk) ? rawRisk : "high";
  const dispArgs = ["--final-review", ...common, "--selection", sel, "--observed", `${sel}.json`];
  const disp = orchCommand(ctx.a, "dispatch-check", dispArgs, FILES);
  const recArgs = [
    "--repo-name",
    ctx.repo,
    ...common,
    "--selection",
    sel,
    "--implementer",
    impl,
    "--from-report",
    `${sel}.md`,
    "--evidence",
    sel,
  ];
  const rec = orchCommand(ctx.a, "review-round", recArgs, FILES);
  const landArgs = [
    "--repo",
    ctx.root,
    "--repo-name",
    ctx.repo,
    "--ref",
    rawRef,
    "--risk",
    risk,
    "--base",
    b,
    "--head",
    hd,
  ];
  const land = landCheckCommand(ctx.a, landArgs, [
    "repo",
    "repo_name",
    "ref",
    "risk",
    "base",
    "head",
  ]);
  const tail = setup !== "" ? " --available @available-models.txt" : "";
  return `${setup}run ${select}; dispatch the selected reviewer for ${b}..${hd} (full), save the observation in ${sel}.json and the verdict in ${sel}.md; run ${disp}; run ${rec}; run ${land}${tail}`;
}

export function correctionSelectionAction(
  ctx: Pick<CorrectionContext, "a" | "root" | "repo">,
  ref: string,
  b: string,
  hd: string,
  impl: string,
  sel: string,
): { setup: string; select: string; common: string[] } {
  const rawRisk = optStr(ctx.a, "risk");
  const rawOffers = optStr(ctx.a, "available");
  const risk = isStr(rawRisk) ? rawRisk : "high";
  const offers = isStr(rawOffers) ? rawOffers : "@available-models.txt";
  const setup = offers.startsWith("@")
    ? "save current provider:model offers in available-models.txt; "
    : "";
  const common = ["--ref", ref, "--repo-dir", ctx.root, "--base", b, "--head", hd];
  const selFlags = [
    "--role",
    "reviewer",
    "--final-review",
    "--repo",
    ctx.repo,
    ...common,
    "--implementer",
    impl,
    "--complexity",
    "hard",
    "--risk",
    risk,
    "--available",
    offers,
    "--run-id",
    sel,
  ];
  const select = orchCommand(ctx.a, "select", selFlags, FILES);
  return { setup, select, common };
}
