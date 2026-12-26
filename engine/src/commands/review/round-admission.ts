import { statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { watchPlainGit } from "./git-watch.ts";
import { cleanRef, isCommitSha, MalformedRowError, toplevel } from "./node-round-adapters.ts";
import * as h from "./node-round-helpers.ts";
import { portedLocalRef } from "./node-round-io.ts";
import { createReadJournal, type ReadJournal } from "./read-journal.ts";
import type { Git } from "./refs.ts";
import { expandUser, isAscii } from "./report-text.ts";
import {
  rejectMalformed,
  inspectsTarget,
  reviewOptionsField,
  loadPolicy,
  assetsPath,
  parseAssets,
  preference,
  strip,
  pythonRegex,
  checkoutGit,
  isDict,
  pyJsonLoads,
  type PyObject,
  pyTruthy,
  fetchRepositories,
  type Aliases,
  aliasRepo,
  repoAliases,
  validRepoName,
  remoteNames,
  forgeIdentity,
  forgeRef,
} from "./round-adapters.ts";

const number = pythonRegex(String.raw`^(?:pr[-_ #]+|#)?0*([0-9]+)\Z`, "i");
const routes = "(?:pull-requests|pulls?|issues|merge_requests)";
const excluded = pythonRegex(String.raw`[@?]|-${routes}-|/${routes}(?:/|\Z)`, "i");
const suffix = pythonRegex(String.raw`(?=((?:#|[-/]${routes}[-/])[./]*))`, "ig");
const github = pythonRegex(String.raw`^github\.com/[a-z0-9._-]+/[a-z0-9._-]+\Z`);
type RoundRef = ReturnType<typeof classify>;
function classify(a: h.Row) {
  const raw = strip(h.named(a.ref) ?? "");
  if (raw !== "" && raw !== a.ref) h.defer("unsupported review ref");
  const forge = forgeRef(raw);
  const local = cleanRef(raw) ?? "";
  if (!isAscii(raw)) h.defer("non-ASCII review ref");
  if (forge) {
    if (
      !github.test(forge.name) ||
      raw !==
        (forge.route === undefined
          ? forge.name + "#" + forge.item
          : "https://" + forge.name + "/pull/" + forge.item)
    )
      h.defer("noncanonical review ref");
  } else if (raw !== "") {
    const unsafe = (s: string) => s === "item" || s.length >= 64 || excluded.test(s);
    const full = a.full === true && number.test(raw);
    if (full || [raw, local].some(unsafe) || portedLocalRef(raw, local) === undefined)
      h.defer("unsupported review ref");
  }
  const label = forge && forge.route === undefined ? raw : local;
  return { raw, forge, label, item: forge?.item ?? number.exec(raw)?.[1] };
}

function load(journal: ReadJournal, path: string) {
  const file = journal.readFile(path);
  if (file.kind === "dangling") return h.defer("unreadable assets");
  const text =
    file.kind === "file"
      ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(file.bytes)
      : "";
  const parsed = parseAssets(text, path);
  if (!parsed.ok) return h.defer("invalid assets");
  const map = parsed.assets;
  if (map.has("harnesses")) h.defer("harness overlays");
  const transfers = preference(map, "review.repo_transfers");
  if (transfers !== undefined && (!(transfers instanceof Map) || transfers.size !== 0))
    h.defer("repo_transfers needs Python");
  if (preference(map, "review.post_cap_fix_review") === "once")
    h.defer("post_cap_fix_review=once is not ported");
  return { map, text };
}

function scan(journal: ReadJournal, path: string, visit: (row: PyObject) => void) {
  journal.scanLedger(path, (view) => {
    for (const segment of view.archives) {
      const archived = journal.readFile(segment);
      if (archived.kind !== "file") return h.defer("archive changed");
      scanLines(segment, [archived.bytes], visit);
    }
    scanLines(path, view.readActiveChunks(), visit);
  });
}

function scanLines(path: string, chunks: Iterable<Uint8Array>, visit: (row: PyObject) => void) {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let first = true;
  const line = (text: string) => {
    if (text.includes("\r")) h.defer("ledger has carriage returns");
    if (first && text.startsWith("\ufeff")) rejectMalformed(path, 1);
    first = false;
    if (strip(text) === "") return;
    const row = pyJsonLoads(text, true);
    if (!isDict(row)) return h.defer("malformed review ledger");
    visit(row);
  };
  let pending = "";
  for (const bytes of chunks) {
    const lines = (pending + decoder.decode(bytes, { stream: true })).split("\n");
    pending = lines.pop() ?? "";
    for (const text of lines) line(text);
  }
  line(pending + decoder.decode());
}

function verifiedRepo(id: ReturnType<PyObject["get"]>, ref: NonNullable<RoundRef["forge"]>) {
  if (
    !isDict(id) ||
    id.size !== 6 ||
    id.get("version") !== 1 ||
    id.get("kind") !== "pr" ||
    id.get("item_id") !== ref.item ||
    id.get("authority") !== "github.com"
  )
    return undefined;
  const proof = id.get("proof");
  const path = id.get("repo_path");
  if (!isDict(proof) || typeof path !== "string") return undefined;
  if (proof.get("route") !== ref.route || proof.size !== (ref.route === undefined ? 1 : 2))
    return undefined;
  const name = "github.com/" + path;
  return proof.get("fetch") === name ? name : undefined;
}

function validateIdentity(ref: RoundRef, row: PyObject, aliases: Aliases) {
  const id = row.get("ref_identity");
  if (ref.forge) {
    if (verifiedRepo(id, ref.forge) !== ref.forge.name) h.defer("unverified review history");
    return;
  }
  const repo = aliasRepo(row.get("repo"), aliases);
  if (
    ref.item !== undefined ||
    (row.has("ref_identity")
      ? !isDict(id) ||
        id.size !== 4 ||
        id.get("version") !== 1 ||
        id.get("kind") !== "local" ||
        id.get("local_id") !== ref.raw ||
        repo === null ||
        aliasRepo(id.get("namespace"), aliases) !== repo
      : ref.raw !== row.get("ref") || ref.raw.length >= 64)
  )
    h.defer("local ref collision");
}

function outsideScope(row: PyObject) {
  const event = row.get("event");
  const skill = row.get("component") === "skill:agent-orchestration";
  if (skill && (event === "review-round" || event === "self-review" || event === "review-cap"))
    h.defer("unported review history");
  if (event === "identity-correction") {
    if (typeof row.get("row_digest") === "string") h.defer("unported review history");
    return true;
  }
  return skill || event === "gate" || event === "usage" || event === "quota-sample";
}

const token = pythonRegex("^([^/?#]+)");
const leading = pythonRegex("^0*([0-9]+)");
const digits = pythonRegex(String.raw`^0*([0-9]+)\Z`);
function planIndex(aliases: Aliases) {
  const implementations = new Set<string>();
  const bases = new Set<string>();
  function visit(row: PyObject, label: string) {
    const base = h.named(row.get("base"))?.toLowerCase();
    if (base === undefined || !isCommitSha(base)) return;
    const key = JSON.stringify([aliasRepo(row.get("repo"), aliases), label, base]);
    const id = row.get("ref_identity");
    if (row.get("event") === "implementation") {
      if (
        isDict(id)
          ? id.get("kind") === "local"
          : label.length < 64 && !forgeRef(label) && !number.test(label)
      )
        implementations.add(key);
    } else if (row.get("event") === "review-round" && implementations.has(key)) bases.add(base);
  }
  return { visit, bases };
}

function checkPlanTips(git: Git, bases: Set<string>) {
  const listing = git(["for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes"]);
  if (listing.code !== 0) h.defer("unported review history");
  const tips = new Set<string>();
  for (const line of listing.stdout.split("\n")) {
    const [name = "", tip = ""] = line.split(" ");
    if (name.endsWith("/HEAD") && tip !== "") tips.add(tip);
  }
  if (tips.size === 1 && [...tips].some((tip) => bases.has(tip)))
    h.defer("unported review history");
}

function history(journal: ReadJournal, path: string, a: h.Row, ref: RoundRef, aliases: Aliases) {
  const plans = planIndex(aliases);
  function deferMixed(): never {
    if (ref.forge?.route !== undefined) h.defer("--ref URL needs argparse");
    return h.defer("mixed review ref spellings");
  }
  function checkMixed(row: PyObject, label: string) {
    const id = row.get("ref_identity");
    const item = isDict(id) ? h.named(id.get("item_id")) : undefined;
    if (ref.item === undefined) {
      if (isDict(id) && [item, id.get("local_id")].includes(ref.raw)) deferMixed();
    } else if ([digits.exec(item ?? "")?.[1], number.exec(label)?.[1]].includes(ref.item))
      deferMixed();
    for (const source of [label, isDict(id) ? (h.named(id.get("local_id")) ?? "") : ""])
      for (const m of source.matchAll(suffix)) {
        const tail = source.slice(m.index + (m[1]?.length ?? 0));
        const pattern = ref.item === undefined ? token : leading;
        if (pattern.exec(tail)?.[1] === (ref.item ?? ref.raw)) deferMixed();
      }
  }
  const projects = new Set<string | null>();
  const visit = (row: PyObject) => {
    if (outsideScope(row)) return;
    const label = row.get("ref");
    if (typeof label !== "string") {
      if (row.has("ref_identity")) h.defer("unported review history");
      return;
    }
    if (ref.item !== undefined) plans.visit(row, label);
    if (label !== ref.label) return checkMixed(row, label);
    projects.add(aliasRepo(row.get("repo"), aliases));
    if (pyTruthy(row.get("cap_cycle")) || pyTruthy(row.get("adjudication_ids")))
      h.defer("unported review history");
    if (
      row.get("decision") === "final-review" &&
      h.isStr(a.run_id) &&
      row.get("worker_run") === a.run_id &&
      !h.isSet(a.selection)
    )
      h.defer("target tip requires network or unported policy");
    validateIdentity(ref, row, aliases);
  };
  let hold: string | undefined;
  try {
    scan(journal, path, visit);
  } catch (error) {
    if (!(error instanceof MalformedRowError)) throw error;
    if (ref.raw === "" || inspectsTarget(a)) return h.defer("malformed review ledger");
    hold = "hold review; " + error.message;
  }
  const base = h.named(a.base)?.toLowerCase();
  const overlaps = base !== undefined && (!isCommitSha(base) || plans.bases.has(base));
  if (plans.bases.size > 0 && (!ref.forge || overlaps)) h.defer("unported review history");
  const admissionHold = (repo: string) => {
    if (projects.size > 1 || (projects.size === 1 && !projects.has(repo)))
      h.defer("cross-project ref requires Python admission");
    return hold;
  };
  const bases = base === undefined && !h.isSet(a.head) ? plans.bases : undefined;
  return { hold, admissionHold, bases };
}

function verifyForge(
  forge: NonNullable<ReturnType<typeof forgeRef>>,
  journal: ReadJournal,
  root: string,
  env: h.Env,
  read: Git,
  bases: Set<string> | undefined,
) {
  watchPlainGit(journal, root, env, { mode: "refs", requireFullHistory: true });

  if (bases !== undefined && bases.size > 0) checkPlanTips(read, bases);
  const listing = read(["remote"]);
  const git: Git = (args) => (args.length === 1 && args[0] === "remote" ? listing : read(args));
  const names = remoteNames(git);
  const fetched = new Set(fetchRepositories(git, names).map(([, repo]) => repo));
  if (!fetched.has(forge.name)) h.defer("unmatched review ref");
  return { git, identity: forgeIdentity(forge, fetched, false) };
}
export function admitRound(a: h.Row, cwd: string, env: h.Env): Admission {
  const ref = classify(a);
  if (h.isSet(a.now)) h.nowIso(a.now);
  const journal = createReadJournal();
  const ap = resolve(cwd, h.named(a.assets) ?? assetsPath(env, env.HOME ?? ""));
  const path = resolve(cwd, h.named(a.ledger) ?? join(dirname(ap), "ledger.jsonl"));
  const assets = load(journal, ap);
  if (statSync(dirname(path), { throwIfNoEntry: false })?.isDirectory() !== true)
    h.defer("missing review ledger directory");
  const aliases = repoAliases(assets.map);
  const { hold, admissionHold, bases } = history(journal, path, a, ref, aliases);
  const root = h.isStr(a.repo_dir)
    ? resolve(cwd, expandUser(a.repo_dir, env.HOME))
    : (toplevel({ cwd, env }) ?? cwd);
  const policy = loadPolicy(root, (file) => {
    const read = journal.readFile(join(root, file));
    return read.kind === "file" ? read.bytes : undefined;
  });
  const opts = policy.fields.get("Review-options");
  const checkout = policy.fields.get("Repo-name");
  const applies = () =>
    h.isStr(a.repo_dir) ||
    !h.isStr(a.repo) ||
    aliasRepo(a.repo, aliases) === aliasRepo(checkout, aliases);
  const once = () => opts !== undefined && reviewOptionsField(opts)?.post_cap_fix_review === "once";
  if (once() && applies()) h.defer("post_cap_fix_review=once is not ported");
  const invalid = () => h.isStr(hold) && h.isStr(checkout) && !validRepoName(strip(checkout));
  const fallback = () => (invalid() ? h.defer("Repo-name needs Python") : checkout);
  const project = h.named(a.repo) ?? fallback();
  if (!h.isSet(a.selection) && project !== undefined && validRepoName(strip(project)))
    admissionHold(aliasRepo(project, aliases) ?? project);
  const read = checkoutGit({ cwd: root, env });
  const { git, identity } =
    ref.forge && hold === undefined
      ? verifyForge(ref.forge, journal, root, env, read, bases)
      : { git: read, identity: undefined };
  const verify = () => {
    if (!journal.verify({ invalidates: () => true })) throw new h.Changed("review inputs changed");
    return undefined;
  };
  const heldRepo = hold === undefined ? undefined : project;
  return { root, assets, admissionHold, git, identity, verify, label: ref.label, heldRepo };
}
export interface Admission {
  root: string;
  assets: h.RoundAssets;
  heldRepo: string | undefined;
  admissionHold: (repo: string) => string | undefined;
  git: Git;
  identity: h.Row | undefined;
  verify: () => undefined;
  label: string;
}
