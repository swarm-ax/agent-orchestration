// Shared evidence for review-round and land-check after a final cap verdict.
import { pyRepr } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import * as models from "../../reviewer-selection/entry.ts";
import { aliasRepo } from "../landing/entry.ts";
import { VersionObservation } from "../landing/version-observation.ts";
import * as authors from "./node-correction-authors.ts";
import * as rev from "./node-round-adapters.ts";
import * as h from "./node-round-helpers.ts";

export const plainPath = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    if (ch < 32 || ch > 126 || ch === 34 || ch === 92) return false;
  }
  return true;
};

const indexLine = pythonRegex(String.raw`^index [0-9a-f]+\.\.[0-9a-f]+(?: [0-7]+)?\n`);
const hunk = pythonRegex(String.raw`^@@ -[0-9]+(,[0-9]+)? \+[0-9]+(,[0-9]+)? @@`);

// Compare the two PR diffs, not the replay tree against HEAD. Python removes blob IDs
// and hunk offsets before comparing each file, so upstream-only edits disappear.
function patchFiles(git: rev.Git, base: string, head: string) {
  const flags =
    "--no-ext-diff --no-textconv --no-color --no-renames --binary --full-index --src-prefix=a/ --dst-prefix=b/ --unified=3 --submodule=short --ignore-submodules=none";
  const diff = git(["--no-replace-objects", "diff", ...flags.split(" "), base, head, "--"]);
  if (diff.code !== 0) return undefined;
  // The patch hash writer also reads normalized stdout. Never record a lossy digest.
  if (diff.stdoutBytes.includes(13)) return h.defer("post-cap CR diff needs Python");
  const files = new Map<string, string>();
  if (diff.stdout.includes("\uFFFD")) return h.defer("invalid patch text");
  for (const section of ("\n" + diff.stdout.slice(0, -1)).split("\ndiff --git ").slice(1)) {
    const lines = section.split("\n");
    const header = lines.shift() ?? "";
    const path = header.slice(2, (header.length - 1) / 2);
    if (!plainPath(path) || header !== "a/" + path + " b/" + path)
      return h.defer("non-ASCII diff path needs Python");
    files.set(
      path,
      lines
        .filter((l) => !indexLine.test(l + "\n"))
        .map((l) => l.replace(hunk, "@@ -0$1 +0$2 @@"))
        .join("\n"),
    );
  }
  return files;
}

export function movedHold(
  c: Pick<authors.CorrectionContext, "root" | "a" | "repo" | "env"> & { git?: rev.Git },
  ref: string,
  fin: rev.Row,
  b: string,
  hd: string,
  close: string,
): string | undefined {
  const git = c.git ?? authors.makeCorrectionGit(c.root, c.env);
  if (
    !h.isStr(fin.base) ||
    !h.isStr(fin.head) ||
    ![fin.base, fin.head, b, hd].every(rev.isCommitSha)
  )
    return h.defer("post-cap range unavailable");
  const before = patchFiles(git, fin.base, fin.head);
  const after = patchFiles(git, b, hd);
  const result = new VersionObservation(git, c.root, ref).transition(fin, b, hd, {
    allowUnionConflict: true,
  });
  if (result.error) {
    const { missing, endpoints, recovery } = result.error;
    const retry = authors.capCmd(c.a, ref, c.repo, c.root, "--base", b, "--head", hd);
    return `missing ${missing} for ${endpoints.join(" ")}; ${recovery}; retry ${retry}`;
  }
  if (
    result.headMoved &&
    (result.kind === "base-update-preserving-patch" || result.kind === "base-update-union-conflict")
  )
    return undefined;
  if (!before || !after) return h.defer("post-cap range unavailable");
  const paths = [...new Set([...before.keys(), ...after.keys()])]
    .filter((k) => before.get(k) !== after.get(k))
    .sort();
  return paths.length > 0
    ? `the PR patch changed after the cap (${paths.join(", ")}), so run ${close}`
    : `run ${close}`;
}

export function capBinding(
  entries: readonly import("./ledger-read.ts").Entry[],
  aliases: authors.CorrectionContext["aliases"],
  row: rev.Row,
  final: rev.Row,
  matches: (model: string) => boolean,
  shadowMatch: authors.CorrectionContext["shadowMatch"],
): rev.Row | undefined {
  const sameRange = (entry: rev.Row) =>
    entry.role === "reviewer" && entry.base === row.base && entry.head === row.head;
  const matchesReviewer = (entry: rev.Row) =>
    (entry.provider ?? null) === (row.provider ?? null) &&
    (entry.effort ?? null) === (row.effort ?? null) &&
    typeof entry.model === "string" &&
    matches(entry.model);
  const receipts = new Map<unknown, unknown>();
  let started = false;
  for (const [, raw] of entries) {
    const admitted =
      aliasRepo(raw.get("repo"), aliases) === row.repo &&
      rev.capRefKey(raw.get("ref")) === rev.capRefKey(row.ref);
    if (!shadowMatch && !admitted) continue;
    const entry = rev.reviewRow(raw, { allowFloat: true });
    if (shadowMatch && !shadowMatch(entry, admitted, "selected-review")) continue;
    const { event, run_id: run, worker_run: worker } = entry;
    if (event === "review-round") {
      if (rev.sameRun(run, row.run_id)) break;
      if (rev.sameRun(run, final.run_id)) started = true;
    }
    if (!started || !sameRange(entry)) continue;
    const key = run ?? null;
    if (event === "select-receipt") receipts.set(key, entry.rung);
    if (event !== "select") continue;
    if (!rev.sameRun(worker, row.run_id)) {
      if (rev.truthy(worker)) return undefined;
      continue;
    }
    const rung = receipts.get(key);
    if (rev.truthy(rung) && rev.pyEquals(rung, entry.requested) && matchesReviewer(entry))
      return entry;
  }
  return undefined;
}

export function capAuthor(
  catalog: models.Catalog,
  name: unknown,
): { author: models.CatalogModel; family: string } {
  if (typeof name !== "string") throw new rev.Defer("cap author name");
  const author = models.resolveImplementer(catalog, name);
  if (!author) {
    if (!rev.isAscii(name)) throw new rev.Defer("cap author spelling");
    throw new rev.PyValueError(
      `restore model ${pyRepr(name)} in the catalog and run orch.py check`,
    );
  }
  const family = models.family(author);
  if (family === undefined) throw new rev.Defer("cap author family");
  return { author, family };
}

export function independentReviewer(input: {
  names: Set<unknown>;
  catalog: models.Catalog;
  reviewer: models.CatalogModel;
  required: boolean;
  options: rev.Row;
  explicit: boolean;
  exposed: Set<string>;
  usable?: Set<string> | undefined;
}): boolean {
  const { names, catalog, reviewer, required, options, explicit, exposed, usable } = input;
  const families = new Set<string>();
  let excluded = false;
  for (const name of names) {
    const { author: model, family } = capAuthor(catalog, name);
    if (!rev.freshContextEligible(model, reviewer)) excluded = true;
    families.add(family);
  }
  if (families.size > 1)
    for (const family of families) {
      exposed.add(family);
      usable?.add(family);
    }
  const family = models.family(reviewer);
  return (
    !excluded &&
    (!families.has(family ?? "") ||
      rev.sameFamilyAllowed(required, options, explicit, exposed, family, usable))
  );
}

function familySet(value: unknown): Set<string> {
  if (value === undefined) return new Set();
  if (!Array.isArray(value) || !value.every((v): v is string => typeof v === "string"))
    return h.defer("cap families");
  return new Set(value);
}

// selected-review compares against the undecorated record. Reuse command admission only
// when its local spelling and that record identify the same target. Do this before replay.
const localLabel = pythonRegex(String.raw`^[A-Za-z0-9_.-]{1,63}\Z`);
export function precheckUpdate(
  input: Pick<rev.RecordInput, "path" | "aliases">,
  rawRef: unknown,
  ref: unknown,
  repo: string,
  same: authors.CorrectionContext["shadowMatch"],
): void {
  if (
    !h.isStr(ref) ||
    rawRef !== ref ||
    !localLabel.test(ref) ||
    rev.capRefKey(ref) !== ref ||
    ref.toLowerCase().startsWith("pr-")
  )
    return h.defer("post-cap comparison target needs Python");
  for (const [, raw] of rev.reviewEntries(input.path, {
    strict: true,
    events: [...authors.AUTH_EVENTS, "select-receipt"],
  })) {
    const row = rev.reviewRow(raw, { allowFloat: true });
    // A ranking projection can reject a different label even when command admission
    // recognizes its local identity. Do not substitute the snapshot decision in that case.
    if (row.event === "select" || row.event === "select-receipt" || row.event === "review-round") {
      const hit = aliasRepo(row.repo, input.aliases) === repo && rev.capRefKey(row.ref) === ref;
      if (!same || same(row, hit, "selected-review") !== hit || (hit && row.ref !== ref))
        return h.defer("post-cap ranking identity needs Python");
    }
    if (row.event === "select") {
      familySet(row.review_families);
      if (Array.isArray(row.usable_review_families)) familySet(row.usable_review_families);
    }
    for (const name of [row.model, row.implementer, row.effective])
      if (typeof name === "string" && !rev.isAscii(name)) return h.defer("cap author spelling");
  }
}

/** selected_review for a fresh full rebase. checkCapRebase already checked the range and run. */
function selectedUpdate(
  ctx: authors.CorrectionContext,
  git: rev.Git,
  row: rev.Row,
  final: rev.Row,
  options: rev.Row,
  authorRuns: () => ReadonlySet<string>,
): boolean {
  if (
    row.cap_decision !== "close-and-redesign" &&
    (row.cap_decision !== "land" ||
      rev.reviewOutcome(row, 1, options as unknown as rev.ReviewOptions) !== "clean")
  )
    return false;
  const { names, primary } = authors.correctionAuthors(
    ctx,
    git,
    String(row.ref),
    final,
    String(row.base),
    String(row.head),
    true,
  );
  if (authorRuns().has(String(rev.runKey(row.run_id)))) return false;
  const { ap, catPath } = authors.resolveCatalogPaths(ctx);
  const catalog = models.loadCatalog(catPath, ap);
  const resolveName = (v: unknown) => models.resolveModel(catalog, v)[0];
  const reviewer = resolveName(row.model);
  const author = h.isStr(row.implementer) ? resolveName(row.implementer) : undefined;
  if (!reviewer || !author || author !== resolveName(primary)) return false;
  const entries = rev.reviewEntries(ctx.path, {
    strict: true,
    events: ["review-round", "select-receipt", "select"],
  });
  const bound = capBinding(
    Array.from(entries),
    ctx.aliases,
    row,
    final,
    (name) => resolveName(name) === reviewer,
    ctx.shadowMatch,
  );
  if (!bound) return false;
  const required = rev.truthy(options.cross_family_high_risk) && bound.risk === "high";
  const exposed = familySet(bound.review_families);
  const usable = Array.isArray(bound.usable_review_families)
    ? familySet(bound.usable_review_families)
    : authors.usableFamilies(ctx, catalog, author, bound);
  const policy = rev.truthy(final.cap_cycle)
    ? ctx.initialTarget?.policy
    : rev.projectOptions(ctx.root, false);
  if (!policy) return h.defer("cap target policy");
  const explicit = rev.explicitCrossFamily(policy);
  return independentReviewer({
    names,
    catalog,
    reviewer,
    required,
    options,
    explicit,
    exposed,
    usable,
  });
}

export function updateHooks(
  ctx: authors.CorrectionContext,
  ref: string,
  capRuns: () => ReadonlySet<string>,
): Pick<rev.CapHooks, "selectedReview" | "updatedRangeAction"> {
  const git = authors.makeCorrectionGit(ctx.root, ctx.env);
  return {
    selectedReview: (row, fin, opts) => selectedUpdate(ctx, git, row, fin, opts, capRuns),
    updatedRangeAction: (fin, b, hd) =>
      authors.buildUpdatedRangeAction(ctx, git, ref, fin, b, hd, false),
  };
}
