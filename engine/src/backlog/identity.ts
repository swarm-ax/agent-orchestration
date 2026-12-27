import { strip } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";

export type IssueKey = [string | null, number];
type State = "open" | "closed" | "merged";
type Observation = [State | null, boolean];
type Cached = { repo: string; number: number; state: State; fresh: boolean };
export type Row = Readonly<Record<string, unknown>>;

const number = "[1-9][0-9]{0,9}";
const current = pythonRegex(String.raw`^(?:([\w.-]+/[\w.-]+)#|#)(${number})\Z`);
const url = pythonRegex(
  String.raw`^https://(?:redirect\.)?github\.com/([^/]+/[^/]+)/issues/(${number})/?\Z`,
  "i",
);
const historical = pythonRegex(
  String.raw`^(?:https:-github\.com-([\w.-]+)-issues-|([\w.-]+)#)(${number})\Z`,
  "i",
);
const bare = pythonRegex(`^${number}\\Z`);
const forgeName = pythonRegex(String.raw`^[a-z0-9][a-z0-9-]*/[a-z0-9_.-]+\Z`, "i");
const qualifiedRef = pythonRegex(
  String.raw`^([a-z0-9][a-z0-9.-]*(?::[0-9]+)?/(?:[A-Za-z0-9_.~-]+/)*[A-Za-z0-9_.~-]+)#([A-Za-z0-9][A-Za-z0-9_.:-]*)\Z`,
);
const numberedRef = pythonRegex(String.raw`^(?:PR[- #]|#)([0-9]+)\Z`, "i");
const historicalPr = pythonRegex(String.raw`^https:-github\.com-([\w.-]+)-pull-([0-9]+)\Z`, "i");
const pathPrefix = pythonRegex(String.raw`^(?:[/~\\]|\.\.?/|[A-Za-z]:)`);
const pathTail = pythonRegex(String.raw`[/\\]+\Z`);
const separator = pythonRegex(String.raw`[/\\]`);
const nonAscii = pythonRegex(String.raw`[^\x00-\x7f]`);
// These characters match ASCII letters under Python's Unicode IGNORECASE.
const pythonCaseVariants = pythonRegex("[İıſK]");
const refChars = pythonRegex("[^A-Za-z0-9._#:-]+", "g");
const refEdges = pythonRegex(String.raw`^-+|-+\Z`, "g");

/** Stops an unsupported input before attribution or ranking can use a partial result. */
export class UnsupportedBacklog extends Error {}

function requirePortableCase(text: string): void {
  if (pythonCaseVariants.test(text)) throw new UnsupportedBacklog("Unicode forge reference");
}

function fold(text: string): string {
  if (nonAscii.test(text)) throw new UnsupportedBacklog("Unicode repository identity");
  return text.toLowerCase();
}

export function forgeRepo(raw: string | null): string | null {
  if (raw === null) return null;
  const text = fold(raw);
  return forgeName.test(text) && !text.endsWith("/.") && !text.endsWith("/..") ? text : null;
}

export function issueRef(raw: unknown, legacy = false): IssueKey | null {
  if (typeof raw !== "string") return null;
  const text = strip(raw);
  requirePortableCase(text);
  const explicit = current.exec(text) ?? url.exec(text);
  const old = legacy && explicit === null ? historical.exec(text) : null;
  const repo = explicit?.[1] ?? old?.[1] ?? old?.[2] ?? null;
  const n = Number(explicit?.[2] ?? old?.[3]);
  if (!(n < 2 ** 31) || (explicit !== null && repo !== null && forgeRepo(repo) === null))
    return null;
  return [repo === null ? null : fold(repo), n];
}

function repoKey(raw: string): string {
  const text = strip(raw).replace(pathTail, ""),
    parts: string[] = [];
  for (const part of text.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") parts.push(part);
    else if (parts.length > 0 && parts.at(-1) !== "..") parts.pop();
    else if (!text.startsWith("/")) parts.push(part);
  }
  const base = (parts.at(-1) ?? (text.startsWith("/") ? "" : ".")).split(separator).at(-1) ?? "";
  return base === "" ? "unknown" : base;
}

export function ledgerRefKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const text = strip(raw);
  if (text === "") return null;
  const label = pathPrefix.test(text) ? (text.replace(pathTail, "").split("/").at(-1) ?? "") : text;
  return label.replaceAll(refChars, "-").replaceAll(refEdges, "").slice(0, 64) || "item";
}

export const storedIssue = (raw: unknown): unknown =>
  typeof raw === "string" && bare.test(raw) ? "#" + raw : raw;

export class BacklogIdentity {
  readonly target: string | null;
  readonly forgeTarget: string | null;
  private readonly aliases: ReadonlyMap<string, string>;
  private readonly states = new Map<string, Observation>();
  private readonly stateRepos = new Map<string, string[]>();

  // The adapter supplies decoded cache states and the resolved, case-sensitive alias closure.
  constructor(repo: string, aliases: ReadonlyMap<string, string>, states: readonly Cached[]) {
    this.aliases = aliases;
    this.target = this.repository(repo);
    this.forgeTarget = forgeRepo(repo);
    for (const cached of [...states].sort((a, b) =>
      a.repo < b.repo ? -1 : Number(a.repo > b.repo),
    )) {
      const name = forgeRepo(cached.repo);
      if (name === null) continue;
      const state = JSON.stringify([name, cached.number]);
      const key = JSON.stringify([this.repository(name), cached.number]);
      const repos = this.stateRepos.get(key) ?? [];
      if (!this.states.has(state)) this.stateRepos.set(key, [...repos, name]);
      this.states.set(state, [cached.state, cached.fresh]);
    }
  }

  repository(raw: unknown): string | null {
    if (typeof raw !== "string" || raw === "") return null;
    return fold(this.repositoryAlias(raw));
  }

  repositoryAlias(raw: string): string {
    const key = repoKey(raw);
    return this.aliases.get(repoKey(key)) ?? key;
  }

  private issueRepo(qualified: string | null, repo: string | null): string | null {
    if (
      qualified === null ||
      (!qualified.includes("/") && repo !== null && qualified.endsWith("-" + repo))
    )
      return repo;
    if (qualified === this.forgeTarget?.replace("/", "-")) return this.target;
    return this.repository(qualified);
  }

  key(raw: unknown, repo: string | null, legacy = false): IssueKey | null {
    const parsed = issueRef(raw, legacy);
    if (parsed === null) return null;
    const [qualified, n] = parsed,
      resolved = this.issueRepo(qualified, repo);
    if (
      this.forgeTarget !== null &&
      qualified !== null &&
      qualified !== this.forgeTarget &&
      this.repository(qualified) === this.target
    )
      return [qualified, n];
    const matches = this.stateRepos.get(JSON.stringify([resolved, n]));
    return this.forgeTarget === null && forgeRepo(qualified) !== null && (matches?.length ?? 0) > 1
      ? [qualified, n]
      : [resolved, n];
  }

  observedRepo(key: IssueKey): string | null {
    const matches = this.stateRepos.get(JSON.stringify(key));
    return matches?.length === 1 ? (matches[0] ?? null) : null;
  }

  observation(ref: string | null, key: IssueKey): Observation {
    const name = ref ?? this.observedRepo(key);
    const cached = this.states.get(JSON.stringify([name, key[1]]));
    return [cached?.[0] ?? null, cached?.[1] ?? false];
  }

  ledgerIdentity(
    raw: unknown,
    repo: unknown,
  ): { key: IssueKey; forge: string | null; observation: Observation } | null {
    const stored = storedIssue(raw);
    const key = this.key(stored, this.repository(repo), true);
    if (key === null) return null;
    const forge =
      forgeRepo(issueRef(stored, true)?.[0] ?? null) ??
      (key[0] === this.target ? this.forgeTarget : null);
    return { key, forge, observation: this.observation(forge, key) };
  }

  context(row: Row): [string | null, string] | null {
    if (typeof row.ref !== "string" || row.ref === "") return null;
    let ref = row.ref,
      repo = this.repository(row.repo);
    if (row.event === "gate") {
      const slash = ref.indexOf("/");
      repo = this.repository(slash === -1 ? ref : ref.slice(0, slash));
      ref = slash === -1 ? "" : ref.slice(slash + 1);
    }
    requirePortableCase(ref);
    const qualified = qualifiedRef.exec(ref),
      pr = historicalPr.exec(ref),
      n = numberedRef.exec(ref);
    if (qualified !== null) {
      repo = this.repository(qualified[1]);
      ref = "#" + qualified[2];
    } else if (n !== null) ref = "#" + n[1];
    else if (pr !== null) {
      repo = this.issueRepo(fold(pr[1] ?? ""), repo);
      ref = "#" + pr[2];
    }
    const cleaned = ledgerRefKey(ref);
    return cleaned === null ? null : [repo, cleaned.toLowerCase()];
  }
}
