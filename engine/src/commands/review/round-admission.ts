import { statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { watchPlainGit } from "./git-watch.ts";
import { cleanRef, isCommitSha, toplevel } from "./node-round-adapters.ts";
import * as h from "./node-round-helpers.ts";
import { portedLocalRef } from "./node-round-io.ts";
import { createReadJournal, type ReadJournal } from "./read-journal.ts";
import type { Git } from "./refs.ts";
import { expandUser, isAscii } from "./report-text.ts";
import {
  rejectMalformed,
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
  aliasRepo,
  repoAliases,
  validRepoName,
  remoteNames,
  forgeIdentity,
  forgeRef,
} from "./round-adapters.ts";

const number = pythonRegex(String.raw`^(?:pr[-_ #]+|#)?0*([0-9]+)\Z`, "i");
const suffix = pythonRegex(String.raw`(?:#|-pull-)0*([0-9]+)\Z`);
const github = pythonRegex(String.raw`^github\.com/[a-z0-9._-]+/[a-z0-9._-]+\Z`);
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
  } else if (
    raw !== "" &&
    (portedLocalRef(raw, local) === undefined || (a.full === true && number.test(raw)))
  )
    h.defer("unsupported review ref");
  return {
    raw,
    forge,
    label: forge && forge.route === undefined ? raw : local,
    item: forge?.item ?? number.exec(raw)?.[1],
  };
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

function verifiedRepo(id: ReturnType<PyObject["get"]>, item: string | undefined) {
  if (
    !isDict(id) ||
    id.size !== 6 ||
    id.get("version") !== 1 ||
    id.get("kind") !== "pr" ||
    id.get("item_id") !== item ||
    id.get("authority") !== "github.com"
  )
    return undefined;
  const proof = id.get("proof");
  const path = id.get("repo_path");
  if (!isDict(proof) || typeof path !== "string") return undefined;
  const route = proof.get("route");
  if (
    proof.has("route")
      ? proof.size !== 2 ||
        typeof route !== "string" ||
        !["pull", "pulls", "pull-requests", "merge_requests"].includes(route)
      : proof.size !== 1
  )
    return undefined;
  const name = "github.com/" + path;
  return proof.get("fetch") === name &&
    github.test(name) &&
    forgeRef(name + "#" + item)?.name === name
    ? name
    : undefined;
}

function validateIdentity(
  ref: ReturnType<typeof classify>,
  row: PyObject,
  aliases: ReturnType<typeof repoAliases>,
) {
  const id = row.get("ref_identity");
  if (ref.forge) {
    if (verifiedRepo(id, ref.item) !== ref.forge.name) h.defer("unverified review history");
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

const digits = pythonRegex(String.raw`^0*([0-9]+)\Z`);
function planIndex(aliases: ReturnType<typeof repoAliases>) {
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

function history(
  journal: ReadJournal,
  path: string,
  a: h.Row,
  ref: ReturnType<typeof classify>,
  assets: h.RoundAssets,
) {
  const aliases = repoAliases(assets.map);
  const plans = planIndex(aliases);
  function deferMixed(): never {
    if (ref.forge?.route !== undefined) h.defer("--ref URL needs argparse");
    return h.defer("mixed review ref spellings");
  }
  const projects = new Set<string | null>();
  scan(journal, path, (row) => {
    if (outsideScope(row)) return;
    const label = row.get("ref");
    if (typeof label !== "string") {
      if (row.has("ref_identity")) h.defer("unported review history");
      return;
    }
    if (ref.forge) plans.visit(row, label);
    if (label !== ref.label) {
      const id = row.get("ref_identity");
      const item = isDict(id) ? h.named(id.get("item_id")) : undefined;
      if (
        ref.item !== undefined &&
        [digits.exec(item ?? "")?.[1], number.exec(label)?.[1], suffix.exec(label)?.[1]].includes(
          ref.item,
        )
      )
        deferMixed();
      return;
    }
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
  });
  const base = h.named(a.base)?.toLowerCase();
  if (plans.bases.size > 0 && base !== undefined && (!isCommitSha(base) || plans.bases.has(base)))
    h.defer("unported review history");
  const admissionHold = (repo: string) => {
    if (projects.size > 1 || (projects.size === 1 && !projects.has(repo)))
      h.defer("cross-project ref requires Python admission");
    return undefined;
  };
  return { admissionHold, bases: base === undefined && !h.isSet(a.head) ? plans.bases : undefined };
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
  const { admissionHold, bases } = history(journal, path, a, ref, assets);
  const root = h.isStr(a.repo_dir)
    ? resolve(cwd, expandUser(a.repo_dir, env.HOME))
    : (toplevel({ cwd, env }) ?? cwd);
  const policy = loadPolicy(root, (file) => {
    const read = journal.readFile(join(root, file));
    return read.kind === "file" ? read.bytes : undefined;
  });
  const options = policy.fields.get("Review-options");
  const aliases = repoAliases(assets.map);
  const checkout = policy.fields.get("Repo-name");
  const applies =
    h.isStr(a.repo_dir) ||
    !h.isStr(a.repo) ||
    aliasRepo(a.repo, aliases) === aliasRepo(checkout, aliases);
  const once = options !== undefined && reviewOptionsField(options)?.post_cap_fix_review === "once";
  if (applies && once) h.defer("post_cap_fix_review=once is not ported");
  const project = h.named(a.repo) ?? checkout;
  if (project !== undefined && validRepoName(strip(project)))
    admissionHold(aliasRepo(project, aliases) ?? project);
  const read = checkoutGit({ cwd: root, env });
  const { git, identity } = ref.forge
    ? verifyForge(ref.forge, journal, root, env, read, bases)
    : { git: read, identity: undefined };
  const verify = () => {
    if (!journal.verify({ invalidates: () => true })) throw new h.Changed("review inputs changed");
    return undefined;
  };
  return { root, assets, admissionHold, git, identity, verify, label: ref.label };
}
export interface Admission {
  root: string;
  assets: h.RoundAssets;
  admissionHold: (repo: string) => undefined;
  git: Git;
  identity: h.Row | undefined;
  verify: () => undefined;
  label: string;
}
