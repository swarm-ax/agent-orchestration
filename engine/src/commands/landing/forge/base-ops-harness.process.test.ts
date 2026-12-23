// Seeded operations for the scripted base differential: worlds with local and missing commits,
// forge remotes, fetches that bring a commit, fail, hang or cannot start, policy trees with every
// mode and row shape `ls_tree` reads, ancestry and merge bases, on deadlines, git deadlines and
// fetch timeouts. A read only hangs under a bounded timeout, and only costs time without Python's
// `_git_cache`, which saves repeated reads.
import { createHash } from "node:crypto";

import type { Answer, WorldSpec } from "./base-world-harness.process.test.ts";
import { generator } from "./gh-harness.process.test.ts";
import type { Gen } from "./gh-harness.process.test.ts";

export type BaseOp = {
  readonly kind: "invariant" | "ensure" | "blob";
  readonly world: WorldSpec;
  readonly cache: boolean;
  readonly gitDeadline: number | null;
  readonly deadline: number | null;
  readonly timeout: number | null;
  readonly target: string | null;
  readonly adapter: string | null;
  readonly check?: Readonly<Record<string, unknown>>;
  readonly require?: boolean;
  readonly shas?: readonly unknown[];
  readonly prHead?: string | null;
  readonly commit?: unknown;
};

// Letters in every name, so a lost lower-casing shows.
export const SHA = {
  O: "1a".repeat(20),
  N: "2b".repeat(20),
  H: "3c".repeat(20),
  R: "4d".repeat(20),
  X: "5e".repeat(20),
  Y: "6f".repeat(20),
  W: "7a".repeat(32),
};
const COMMITS = Object.values(SHA);
const [B1, B2, A1, A2] = ["c", "d", "e", "f"].map((char) => char.repeat(40)) as [
  string,
  string,
  string,
  string,
];
const WIDE = "9".repeat(64);
const row = (mode: string, type: string, oid: string, name: string) =>
  `${mode} ${type} ${oid}\t${name}\0`;
const digest = (orch: string, agents: string) =>
  createHash("sha256").update(`${orch}\0${agents}`).digest("hex");

/** Each `.agents` tree and the orchestration.md it holds, fixed for every op (`""`: none). */
const TREES: Readonly<Record<string, readonly [string, string | null]>> = {
  ["a".repeat(40)]: [row("100644", "blob", B1, "orchestration.md"), B1],
  ["b".repeat(40)]: [row("100644", "blob", B2, "orchestration.md"), B2],
  ["8".repeat(40)]: [row("100755", "blob", WIDE.toUpperCase(), "orchestration.md"), WIDE],
  ["0".repeat(40)]: ["", ""],
  ["ab".repeat(20)]: [row("120000", "blob", B1, "orchestration.md"), null],
  ["ba".repeat(20)]: [row("040000", "tree", B1, "orchestration.md"), null],
};
const TREE_READS: Record<string, Answer> = Object.fromEntries(
  Object.entries(TREES).map(([tree, [out]]) => [
    `ls-tree -z ${tree} -- orchestration.md`,
    { rc: 0, out },
  ]),
);

/** A commit's root listing and the digest Python computes from it, or null. */
function listing(gen: Gen): readonly [Answer, string | null] {
  const trees = Object.keys(TREES);
  const tree = gen.next() < 0.85 ? gen.pick(trees.slice(0, 4)) : gen.pick(trees);
  const orch = TREES[tree]?.[1] ?? null;
  const agents = gen.pick([A1, A1, A2, ""]);
  const agentsRow =
    agents === "" ? "" : row(gen.pick(["100644", "100755"]), "blob", agents, "AGENTS.md");
  if (gen.next() < 0.9) {
    const withTree = gen.next() < 0.85;
    const out = (withTree ? row("040000", "tree", tree, ".agents") : "") + agentsRow;
    const value = withTree ? orch : "";
    return [{ rc: 0, out }, value === null ? null : digest(value, agents)];
  }
  const good = row("040000", "tree", tree, ".agents");
  return gen.pick<readonly [Answer, string | null]>([
    [{ rc: 0, out: good + row("120000", "blob", A1, "AGENTS.md") }, null],
    [{ rc: 0, out: row(gen.pick(["100644", "160000"]), "blob", tree, ".agents") }, null],
    [{ rc: 0, out: good + row("100644", "blob", "abc", "AGENTS.md") }, null],
    [{ rc: 0, out: `${good}100644 blob ${A1} x\tAGENTS.md\0` }, null],
    [{ rc: 0, out: good + row("100644", "blob", A1, "\xe9") }, null],
    [{ rc: 128, err: "fatal: not a tree object\n" }, null],
    [{ rc: 0, out: good + agentsRow.slice(0, -1) }, orch === null ? null : digest(orch, "")],
  ]);
}

const REMOTES: readonly Record<string, Answer>[] = [
  {
    remote: { rc: 0, out: "origin\n" },
    "remote get-url -- origin": { rc: 0, out: "git@github.com:o/r.git\n" },
  },
  {
    remote: { rc: 0, out: "fork\norigin\n" },
    "remote get-url -- fork": { rc: 0, out: "https://github.com/me/r.git\n" },
    "remote get-url -- origin": { rc: 0, out: "ssh://git@github.com/o/r\n" },
  },
  {
    remote: { rc: 0, out: "origin\nfork\n" },
    "remote get-url -- origin": { rc: 0, out: "https://github.com/o/r\n" },
    "remote get-url -- fork": { rc: 0, out: "https://github.com/o/r.git\n" },
  },
  {
    remote: { rc: 0, out: "origin\n" },
    "remote get-url -- origin": { rc: 0, out: "https://gitlab.com/g/p.git\n" },
  },
  {
    remote: { rc: 0, out: "origin\n" },
    "remote get-url -- origin": { rc: 2, err: "error: No such remote\n" },
  },
  { remote: { rc: 128, err: "fatal: not a git repository\n" } },
  { remote: { rc: 0, out: "" } },
];
const UNDECODABLE: readonly Record<string, Answer>[] = [
  {
    remote: { rc: 0, out: "origin\n" },
    "remote get-url -- origin": { rc: 0, out: "git@github.com:o/r\xff\n" },
  },
  { remote: { rc: 0, out: "or\xffigin\n" } },
];

/** What a fetch of `what` does. */
function fetch(gen: Gen, brings: string): Answer {
  const cost = gen.pick([0, 0, 0, 0.5, 1, 5, 16]);
  const roll = gen.next();
  if (roll < 0.5) return { rc: 0, cost, brings: [brings] };
  if (roll < 0.75) return { rc: 128, cost, err: "fatal: remote error: upload-pack: not our ref\n" };
  if (roll < 0.86) return { hang: true };
  if (roll < 0.92) return { oserror: true };
  if (roll < 0.975) return { rc: 0, cost };
  return { rc: 0, cost, err: "remote: \xff\n", brings: [brings] };
}

/** Whether a read may hang (its timeout is bounded) or cost time (Python's cache is off). */
type Slow = { readonly hang: boolean; readonly cost: boolean };

/** A read's answer: its usual one, else a hang or a cost when `slow` allows it. */
function read(gen: Gen, usual: Answer, slow: Slow): Answer {
  if (slow.hang && gen.next() < 0.05) return { hang: true };
  if (slow.cost && gen.next() < 0.2 && "rc" in usual) return { ...usual, cost: gen.pick([0.5, 1]) };
  return usual;
}

function worldOf(
  gen: Gen,
  slow: Slow,
  present: number,
): [WorldSpec, Readonly<Record<string, string | null>>] {
  const { O, N, H, R, X } = SHA;
  const local = COMMITS.filter((sha) => gen.next() < ([O, N, H].includes(sha) ? present : 0.6));
  const remotes = gen.next() < 0.02 ? gen.pick(UNDECODABLE) : gen.pick(REMOTES);
  const reads: Record<string, Answer> = { ...TREE_READS, ...remotes };
  const digests: Record<string, string | null> = {};
  for (const commit of COMMITS) {
    const [answer, value] =
      commit === N && gen.next() < 0.6 ? listingOf(reads, O, digests) : listing(gen);
    reads[`ls-tree -z ${commit} -- .agents AGENTS.md`] = read(gen, answer, slow);
    digests[commit] = value;
    if (gen.next() < 0.03)
      reads[`cat-file -t ${commit}`] = { rc: 0, out: gen.pick(["tree\n", "commit"]) };
  }
  const ancestor = (usual: number) =>
    read(gen, { rc: gen.next() < 0.85 ? usual : gen.pick([1 - usual, 128]) }, slow);
  const first = ancestor(0);
  // The first ancestry step often spends the rest of the deadline, so the second finds it expired.
  const spends = slow.cost && "rc" in first && gen.next() < 0.4;
  reads[`merge-base --is-ancestor ${O} ${N}`] = spends
    ? { ...first, cost: gen.pick([0.5, 1]) }
    : first;
  reads[`merge-base --is-ancestor ${H} ${N}`] = ancestor(1);
  const base = gen.pick([`${R}\n`, `${R}\n`, `${R}\n`, `${X}\n`, `${R}\n${X}\n`, "zz\n"]);
  reads[`merge-base --all ${N} ${H}`] = read(
    gen,
    { rc: gen.next() < 0.93 ? 0 : 1, out: base },
    slow,
  );
  const fetches: Record<string, Answer> = {};
  for (const name of ["origin", "fork"]) {
    for (const commit of COMMITS) fetches[`${name} ${commit}`] = fetch(gen, commit);
    fetches[`${name} refs/pull/12/head`] = fetch(gen, H);
  }
  const peel = gen.next() < 0.03 ? { [gen.pick(COMMITS)]: X } : undefined;
  return [{ local, reads, fetches, ...(peel ? { peel } : {}) }, digests];
}

/** N's listing as O's, so their digests agree. */
function listingOf(
  reads: Readonly<Record<string, Answer>>,
  commit: string,
  digests: Readonly<Record<string, string | null>>,
): readonly [Answer, string | null] {
  const answer = reads[`ls-tree -z ${commit} -- .agents AGENTS.md`];
  const usual = answer !== undefined && "hang" in answer ? { rc: 128 } : answer;
  return [usual ?? { rc: 128 }, digests[commit] ?? null];
}

const vary = (gen: Gen, sha: string): unknown => {
  const roll = gen.next();
  if (roll < 0.02) return gen.pick(["", null]);
  if (roll < 0.03) return "zz";
  if (roll < 0.035) return 7;
  return roll < 0.13 ? sha.toUpperCase() : sha;
};

function check(gen: Gen, digests: Readonly<Record<string, string | null>>) {
  const { O, N, H, R, X } = SHA;
  const own = digests[O] ?? digest(B1, A1);
  const other = digest(B2, A2);
  const odd = gen.pick<unknown>(["", "nothex", own.toUpperCase(), 7]);
  const expected =
    gen.next() < 0.08 ? odd : gen.pick<unknown>([null, null, null, own, own, own, other]);
  const live = gen.pick<unknown>([
    null,
    null,
    null,
    null,
    null,
    expected,
    expected,
    own,
    own,
    other,
    7,
  ]);
  return {
    oldTip: vary(gen, O),
    newTip: vary(gen, gen.next() < 0.8 ? N : gen.pick([O, X])),
    head: vary(gen, gen.next() < 0.9 ? H : X),
    reviewedBase: vary(gen, gen.next() < 0.85 ? R : X),
    expected,
    live,
  };
}

const offset = (gen: Gen, odds: number, values: readonly number[]) =>
  gen.next() < odds ? gen.pick(values) : null;

/** One seeded operation. */
export function baseOp(gen: Gen): BaseOp {
  const roll = gen.next();
  const gitDeadline = offset(gen, 0.45, [0.75, 2.25, 6.25, 30.25]);
  const cache = gitDeadline === null && gen.next() < 0.35;
  const slow = { hang: gitDeadline !== null, cost: !cache };
  const [world, digests] = worldOf(gen, slow, roll < 0.7 ? 0.9 : 0.4);
  const common = {
    world,
    cache,
    gitDeadline,
    deadline: offset(gen, 0.55, [-1, 0.25, 0.5, 0.75, 1, 1.25, 2.25, 6.25, 30.25]),
    timeout: offset(gen, 0.5, [0, 0.01, 0.3, 4.75, 20]),
    target: gen.pick([
      "github.com/o/r#12",
      "github.com/o/r#12",
      "github.com/o/r#12",
      "github.com/o/r#x1",
      "gitlab.com/g/p#3",
      "example.test/o/r#12",
      null,
    ]),
    adapter: gen.pick(["github", "github", "/opt/adapter", null]),
  };
  if (roll < 0.7)
    return { kind: "invariant", ...common, check: check(gen, digests), require: gen.next() < 0.1 };
  if (roll < 0.88) {
    const pool = [...COMMITS, SHA.O.toUpperCase(), "zz", 7, null];
    const shas = Array.from({ length: Math.floor(gen.next() * 7) }, () => gen.pick(pool));
    const prHead = gen.pick([SHA.H, SHA.H.toUpperCase(), SHA.N, null]);
    return { kind: "ensure", ...common, shas, prHead };
  }
  return {
    kind: "blob",
    ...common,
    commit: gen.pick<unknown>([SHA.O, SHA.N, SHA.W, SHA.O.toUpperCase(), "zz", 7]),
  };
}

/** `count` operations from `seed`. */
export function baseOperations(seed: number, count: number): BaseOp[] {
  const gen = generator(seed);
  return Array.from({ length: count }, () => baseOp(gen));
}
