// #617 RR-1: a same-ref row of another project that Python's admission provably leaves out. Python
// judges projects by identity projection, and commits shared with the checkout make it hold; only a
// bare local label with no such evidence is admitted here. Every other shape stays Python's.
import { pythonRegex } from "../../parity/regex.ts";
import { repoKey, validRepoName, type Aliases } from "../landing/identity.ts";
import { policyAtCommit } from "./policy-at-commit.ts";
import type { Git } from "./refs.ts";

interface Fields {
  get(key: string): unknown;
  keys(): Iterable<unknown>;
}

const EVENTS = ["review-round", "self-review", "select", "complete", "dispatch-check"];
// No commit, shadow, link, obligation or cap field: an unknown key is evidence Python might read.
const KEYS = (
  "event repo ref ref_identity run_id role provider model effort result complexity risk ts " +
  "skill_version host_id idempotency_key"
).split(" ");

const FORGE_LIKE = pythonRegex(String.raw`[#/]|\A(?:pr[-_ ]*)?\d+\Z`, "i");

const isFields = (value: unknown): value is Fields => value instanceof Map;

/** Whether `row`'s stored identity is the local label of its own project, or absent. */
function ownLocal(row: Fields, repo: string, label: string): boolean {
  if (![...row.keys()].includes("ref_identity")) return true;
  const id = row.get("ref_identity");
  return (
    isFields(id) &&
    [...id.keys()].length === 4 &&
    id.get("version") === 1 &&
    id.get("kind") === "local" &&
    id.get("namespace") === repo &&
    id.get("local_id") === label
  );
}

/** The row's project when nothing but its label links it to another one, else undefined. */
export function isolatedProject(row: Fields, label: string): string | undefined {
  const repo = row.get("repo");
  if (typeof repo !== "string" || !validRepoName(repo)) return undefined;
  // A numbered or qualified label can name a forge item, which Python compares across projects.
  if (FORGE_LIKE.test(label) || row.get("ref") !== label) return undefined;
  const event = row.get("event");
  if (typeof event !== "string" || !EVENTS.includes(event)) return undefined;
  for (const key of row.keys())
    if (typeof key !== "string" || !KEYS.includes(key)) return undefined;
  return ownLocal(row, repo, label) ? repo : undefined;
}

const LOG = "--no-replace-objects log --all -m --root --no-textconv --format=%H%x20%P -GRepo-name";
const POLICIES = [".agents/orchestration.md", "AGENTS.md"];
const SPACE = pythonRegex(String.raw`\s+`);

/** Every `Repo-name` the checkout's history declares, or undefined when it cannot be ruled out. */
export function declaredNames(root: string, git: Git): readonly string[] | undefined {
  const shallow = git(["rev-parse", "--is-shallow-repository"]);
  const log = git([...LOG.split(" "), "HEAD", "--", ...POLICIES]);
  if (shallow.code !== 0 || shallow.text.trim() !== "false" || log.code !== 0) return undefined;
  const names: string[] = [];
  try {
    for (const commit of new Set(["HEAD", ...log.text.split(SPACE)])) {
      if (commit === "") continue;
      const policy = policyAtCommit(root, commit, git);
      if (policy.errors.length > 0) return undefined;
      const name = policy.fields.get("Repo-name");
      if (name !== undefined) names.push(name);
    }
  } catch {
    return undefined;
  }
  return names;
}

export type History = () => readonly string[] | undefined;

/** Folds case and aliases, so a differently cased old name is not another project. */
function projectName(aliases: Aliases): (value: string) => string {
  const folded = new Map<string, string>();
  for (const old of aliases.keys())
    folded.set(old.toLowerCase(), (aliases.get(old) ?? old).toLowerCase());
  return (value) => {
    const key = repoKey(value).toLowerCase();
    return folded.get(key) ?? key;
  };
}

/**
 * Whether `other`, as `isolatedProject` read it, can be neither `repo` nor another name for it,
 * now or in the checkout's history: a renamed checkout keeps its rows under the old name.
 */
export function disjointFrom(
  other: string | undefined,
  repo: string,
  aliases: Aliases,
  history: History,
): boolean {
  if (other === undefined) return false;
  const name = projectName(aliases);
  if (name(other) === name(repo)) return false;
  const declared = history();
  return declared !== undefined && declared.every((past) => name(past) !== name(other));
}

/** The projects with a row under the requested label, and whether all but `repo`'s can be left out. */
export interface SameRefProjects {
  readonly add: (row: Fields, project: string | null) => void;
  readonly onlyDisjoint: (repo: string, history: History) => boolean;
}

export function sameRefProjects(label: string, aliases: Aliases): SameRefProjects {
  const projects = new Set<string | null>();
  // Projects with a row something besides its label could tie to the requested one.
  const tied = new Set<string | null>();
  return {
    add(row: Fields, project: string | null): void {
      projects.add(project);
      if (isolatedProject(row, label) === undefined) tied.add(project);
    },
    onlyDisjoint(repo: string, history: History): boolean {
      for (const other of projects)
        if (
          other !== repo &&
          (tied.has(other) || !disjointFrom(other ?? undefined, repo, aliases, history))
        )
          return false;
      return true;
    },
  };
}
