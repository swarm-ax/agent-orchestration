// orch_cap_update.patch_hold_detail for --cap. The decision can repin an unclaimed
// review, so only replay evidence can admit it. Patch IDs explain a refusal.
import { pythonRegex } from "../../parity/regex.ts";
import * as land from "../landing/entry.ts";
import { VersionObservation } from "../landing/version-observation.ts";
import type { HoldCtx } from "./node-cap-step.ts";
import { plainPath } from "./node-cap-update.ts";
import { AUTH_EVENTS, makeCorrectionGit } from "./node-correction-authors.ts";
import * as rev from "./node-round-adapters.ts";
import * as h from "./node-round-helpers.ts";

const FILES: readonly string[] = ["assets", "catalog", "ledger"];
export function capCmd(
  a: land.LandArgs,
  r: unknown,
  p: unknown,
  d?: unknown,
  ...x: string[]
): string {
  const f = ["--cap", "--ref", String(r)];
  if (h.isStr(p)) f.push("--repo-name", p);
  if (h.isStr(d)) f.push("--repo-dir", d);
  f.push(...x);
  return land.orchCommand(a, "review-round", f, FILES);
}

const index = pythonRegex(String.raw`^index [0-9a-f]+\.\.[0-9a-f]+(?: [0-7]+)?\n`);
const hunk = pythonRegex(String.raw`^@@ -[0-9]+(,[0-9]+)? \+[0-9]+(,[0-9]+)? @@`);
const flags =
  "diff --no-ext-diff --no-textconv --no-color --no-renames --binary --full-index --src-prefix=a/ --dst-prefix=b/ --unified=3 --submodule=short --ignore-submodules=none".split(
    " ",
  );

// Strip one terminal LF from each section and preserve CR. Git may
// quote a path; Python then displays the entire header, so leave that to Python.
function sections(bytes: Uint8Array) {
  const files = new Map<string, string>();
  const raw = Buffer.from(bytes).toString("latin1");
  for (const section of ("\n" + raw.slice(0, -1)).split("\ndiff --git ").slice(1)) {
    const lines = section.split("\n");
    const header = lines.shift() ?? "";
    const path = header.slice(2, (header.length - 1) / 2);
    if (!plainPath(path) || header !== "a/" + path + " b/" + path)
      return h.defer("non-ASCII diff path needs Python");
    const body = lines
      .filter((l) => !index.test(l + "\n"))
      .map((l) => l.replace(hunk, "@@ -0$1 +0$2 @@"));
    files.set(path, body.join("\n"));
  }
  return files;
}

function patch(git: rev.Git, base: string, head: string) {
  if (rev.reviewCommit(git, base) === undefined || rev.reviewCommit(git, head) === undefined)
    return h.defer("post-cap objects changed");
  const diff = git([...flags, base, head, "--"]);
  if (diff.code !== 0) return h.defer("post-cap diff unavailable");
  const bytes = diff.stdoutBytes;
  if (bytes.includes(0) || diff.stdout.includes("\uFFFD"))
    return h.defer("post-cap binary input needs Python");
  const id = git(["patch-id", "--verbatim"], bytes);
  if (id.code !== 0 || (bytes.length && id.stdout.trim().split(h.SPACES).length !== 2))
    return h.defer("post-cap patch ID unavailable");
  return sections(bytes);
}

function changed(
  git: rev.Git,
  oldBase: string,
  oldHead: string,
  base: string,
  head: string,
  close: string,
) {
  const before = patch(git, oldBase, oldHead);
  const after = patch(git, base, head);
  const paths = [...new Set([...before.keys(), ...after.keys()])]
    .filter((path) => before.get(path) !== after.get(path))
    .sort();
  return paths.length
    ? `the PR patch changed after the cap (${paths.join(", ")}), so run ${close}`
    : `run ${close}`;
}

export function included(c: HoldCtx, ref: string, head: string): string {
  const risk = land.optStr(c.a, "risk") ?? "high";
  const args = [
    "--repo",
    c.root,
    "--repo-name",
    c.repo,
    "--ref",
    ref,
    "--risk",
    risk,
    "--head",
    head,
  ];
  const retry = land.orchCommand(c.a, "land-check", args, [...FILES, "available"]);
  return `the supplied base includes the reviewed head, so recover the full range with ${retry}`;
}

export function queryHold(
  c: HoldCtx,
  ref: string,
  final: rev.Row & { base: string; head: string },
  base: string,
  head: string,
): string | undefined {
  const git = c.git ?? makeCorrectionGit(c.root, c.env);
  const prior = final.base;
  const reviewed = final.head;
  if (rev.reviewCommit(git, base) === base && rev.uniqueMergeBase(git, reviewed, base) === reviewed)
    return included(c, ref, head);
  const result = new VersionObservation(git, c.root, ref).transition(final, base, head, {
    allowUnionConflict: true,
  });
  if (result.error) {
    const { missing, endpoints, recovery } = result.error;
    const retry = capCmd(c.a, ref, c.repo, c.root, "--base", base, "--head", head);
    return `missing ${missing} for ${endpoints.join(" ")}; ${recovery}; retry ${retry}`;
  }
  if (
    result.headMoved &&
    (result.kind === "base-update-preserving-patch" || result.kind === "base-update-union-conflict")
  )
    return undefined;
  return changed(
    git,
    prior,
    reviewed,
    base,
    head,
    capCmd(c.a, ref, c.repo, c.root, "--close-and-redesign"),
  );
}

// A query only builds the next selection. It does not bind a selected review.
// The command builder reads author rows by cap key. Prove that scope admission
// would select exactly those rows, including for a numbered PR.
export function checkQueryAuthors(
  t: rev.CapTurn,
  ref: string,
  final: rev.Row,
  aliases: land.Aliases,
  admission?: h.Admission,
): void {
  if (
    !admission ||
    t.a.ref !== ref ||
    !h.isStr(final.implementer) ||
    !rev.isAscii(final.implementer)
  )
    return h.defer("post-cap author target needs Python");
  const key = rev.capRefKey(ref);
  for (const [, raw] of rev.reviewEntries(t.path, { events: AUTH_EVENTS, strict: true })) {
    const row = rev.reviewRow(raw, { allowFloat: true });
    const keyed = land.aliasRepo(row.repo, aliases) === t.repo && rev.capRefKey(row.ref) === key;
    if (admission.isSame(row, keyed) !== keyed)
      return h.defer("post-cap author identity needs Python");
    if (
      keyed &&
      row.event === "implementation" &&
      rev.truthy(row.model) &&
      (!h.isStr(row.model) || !rev.isAscii(row.model))
    )
      return h.defer("post-cap author spelling needs Python");
  }
}
