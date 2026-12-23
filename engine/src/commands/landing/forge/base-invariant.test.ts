// F10.1-F10.17 rows for the base invariance (`ensure_commits_local`, `policy_blob_oid_local`,
// `is_base_invariant`) on the scripted git of base-world-harness.process.test.ts; the base
// differentials compare the rest with Python.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Defer } from "../../review/report-text.ts";
import type { ForgeItem } from "../forge-item.ts";
import { T0, world } from "./base-world-harness.process.test.ts";
import type { Answer, WorldSpec } from "./base-world-harness.process.test.ts";
import {
  DeadlineExpired,
  ensureCommitsLocal,
  isBaseInvariant,
  policyBlobDigest,
  policyBlobOidLocal,
  remainingDeadline,
} from "./entry.ts";
import type { BaseCheck, LocalGitPorts, PyJson } from "./entry.ts";

const [O, N, H, R, X, Y] = ["1a", "2b", "3c", "4d", "5e", "6f"].map((pair) => pair.repeat(20)) as [
  string,
  string,
  string,
  string,
  string,
  string,
];
const [T1, T2, B1, B2, A1] = ["a", "b", "c", "d", "e"].map((char) => char.repeat(40)) as [
  string,
  string,
  string,
  string,
  string,
];
const ITEM: ForgeItem = { repo: "github.com/o/r", itemId: "12" };
const ORIGIN: Record<string, Answer> = {
  remote: { rc: 0, out: "origin\n" },
  "remote get-url -- origin": { rc: 0, out: "git@github.com:o/r.git\n" },
};
const FETCH = [
  "fetch",
  "--no-write-fetch-head",
  "--no-auto-maintenance",
  "--no-tags",
  "--refmap=",
  "--no-recurse-submodules",
  "--no-prune",
  "--no-prune-tags",
  "--",
];
const row = (mode: string, type: string, oid: string, name: string) =>
  `${mode} ${type} ${oid}\t${name}\0`;

/** The root and `.agents` listings of `commit`, whose `.agents` tree is `tree`. */
function policy(commit: string, tree = T1, orch = B1, root?: string, sub?: string) {
  return {
    [`ls-tree -z ${commit} -- .agents AGENTS.md`]: {
      rc: 0,
      out: root ?? row("040000", "tree", tree, ".agents") + row("100644", "blob", A1, "AGENTS.md"),
    },
    [`ls-tree -z ${tree} -- orchestration.md`]: {
      rc: 0,
      out: sub ?? row("100644", "blob", orch, "orchestration.md"),
    },
  } satisfies Record<string, Answer>;
}

function setup(spec: Partial<WorldSpec>, gitDeadline: number | null = null) {
  const model = world({ local: [], reads: {}, fetches: {}, ...spec });
  const envs: Readonly<Record<string, string>>[] = [];
  const ports: LocalGitPorts = {
    exec: (request) => {
      envs.push(request.env);
      return model.exec(request);
    },
    env: { PATH: "/usr/bin" },
    clock: model.clock,
    gitDeadline,
  };
  return { ...model, ports, envs };
}

const fetchCall = (what: string, ms: number) => ["repo", ...FETCH, "origin", what, ms, null];
const revParse = (sha: string, ms: number | null = null) => [
  "repo",
  "--no-replace-objects",
  "rev-parse",
  "--verify",
  "--end-of-options",
  `${sha}^{commit}`,
  ms,
  null,
];

void test("remainingDeadline: the cap without a deadline, min(left, cap), and expiry", () => {
  const clock = { clock: () => T0 };
  assert.equal(remainingDeadline(clock, null), null);
  assert.equal(remainingDeadline(clock, null, 15), 15);
  assert.equal(remainingDeadline(clock, T0 + 2.25, 15), 2.25);
  assert.equal(remainingDeadline(clock, T0 + 20, 15), 15);
  assert.throws(() => remainingDeadline(clock, T0), DeadlineExpired);
});

void test("F10.1: nothing missing, too many missing, no item or no forge remote: no fetch", () => {
  const present = setup({ local: [O, N], reads: ORIGIN });
  assert.deepEqual([...ensureCommitsLocal(present.ports, "repo", ITEM, [O, N])], []);
  assert.deepEqual(present.calls, [revParse(O), revParse(N)]);
  const many = setup({ reads: ORIGIN });
  assert.deepEqual([...ensureCommitsLocal(many.ports, "repo", ITEM, [O, N, H, R, X])], []);
  assert.equal(many.calls.length, 5);
  // Only distinct lowercase commit names count: 7, "zz", a repeat and an upper-case copy do not.
  const filtered = setup({ reads: ORIGIN });
  ensureCommitsLocal(filtered.ports, "repo", ITEM, [7, "zz", O, O.toUpperCase(), N, H, R]);
  assert.equal(filtered.calls.filter((call) => call[1] === "fetch").length, 4);
  const none = setup({ reads: ORIGIN });
  assert.deepEqual([...ensureCommitsLocal(none.ports, "repo", undefined, [O])], []);
  assert.deepEqual(none.calls, [revParse(O)]);
  for (const reads of [
    { remote: { rc: 128 } },
    {
      remote: { rc: 0, out: "fork\n" },
      "remote get-url -- fork": { rc: 0, out: "https://github.com/me/r\n" },
    },
    { ...ORIGIN, "remote get-url -- origin": { rc: 2 } },
  ] satisfies Record<string, Answer>[]) {
    const run = setup({ reads });
    assert.deepEqual([...ensureCommitsLocal(run.ports, "repo", ITEM, [O])], []);
    assert.ok(!run.calls.some((call) => call[1] === "fetch"), JSON.stringify(reads));
  }
});

void test("F10.2 and F10.3: each fetch is read-only, under min(15 s, timeout) and the deadline", () => {
  const fetches = { [`origin ${O}`]: { rc: 0, brings: [O] }, [`origin ${N}`]: { rc: 1 } };
  const run = setup({ reads: ORIGIN, fetches });
  assert.deepEqual([...ensureCommitsLocal(run.ports, "repo", ITEM, [O, N])], [O]);
  assert.deepEqual(run.calls.slice(2), [
    ["repo", "remote", null, null],
    ["repo", "remote", "get-url", "--", "origin", null, null],
    fetchCall(O, 15000),
    revParse(O),
    fetchCall(N, 15000),
    revParse(N),
  ]);
  const fetchEnv = run.envs[run.calls.findIndex((call) => call[1] === "fetch")];
  assert.equal(fetchEnv?.["GIT_TERMINAL_PROMPT"], "0");
  for (const [timeout, deadline, ms] of [
    [0.01, null, 50],
    [4.75, null, 4750],
    [20, null, 15000],
    [null, T0 + 2.25, 2250],
    [4.75, T0 + 30.25, 4750],
  ] as const) {
    const capped = setup({ reads: ORIGIN });
    ensureCommitsLocal(capped.ports, "repo", ITEM, [O], { timeout, deadline });
    assert.deepEqual(capped.calls.at(-2), fetchCall(O, ms), `${timeout} ${deadline}`);
  }
  const expired = setup({ reads: ORIGIN });
  ensureCommitsLocal(expired.ports, "repo", ITEM, [O, N], { deadline: T0 });
  assert.ok(!expired.calls.some((call) => call[1] === "fetch"));
  // Python's generator stops at the first remote that names the repository.
  const reads = { ...ORIGIN, remote: { rc: 0, out: "origin\nfork\n" } };
  const lazy = setup({ reads });
  ensureCommitsLocal(lazy.ports, "repo", ITEM, [O]);
  assert.ok(!lazy.calls.some((call) => call.includes("fork")));
});

void test("F10.3: a missing GitHub PR head also tries refs/pull/N/head", () => {
  const fetches = { [`origin refs/pull/12/head`]: { rc: 0, brings: [H] } };
  const pull = (item: ForgeItem, adapter: string | null, prHead = H.toUpperCase()) => {
    const url = { rc: 0, out: `git@${item.repo.replace("/", ":")}.git\n` };
    const run = setup({ reads: { ...ORIGIN, "remote get-url -- origin": url }, fetches });
    const got = ensureCommitsLocal(run.ports, "repo", item, [H], { prHead, adapter });
    return [[...got], run.calls.filter((call) => call[1] === "fetch").length];
  };
  assert.deepEqual(pull(ITEM, null), [[H], 2]);
  const other = { repo: "example.test/o/r", itemId: "12" };
  assert.deepEqual(pull(other, "github"), [[H], 2]);
  assert.deepEqual(pull(other, "/opt/adapter"), [[], 1]);
  assert.deepEqual(pull({ ...ITEM, itemId: "x12" }, "github"), [[], 1]);
  assert.deepEqual(pull(ITEM, "github", N), [[], 1]);
  // The first fetch hangs past the deadline, so the pull ref is never fetched.
  const slow = setup({ reads: ORIGIN, fetches: { ...fetches, [`origin ${H}`]: { hang: true } } });
  ensureCommitsLocal(slow.ports, "repo", ITEM, [H], { prHead: H, deadline: T0 + 2.25 });
  assert.deepEqual(
    slow.calls.filter((call) => call[1] === "fetch"),
    [fetchCall(H, 2250)],
  );
});

void test("output Python cannot decode defers: before any fetch for a remote, after it for a fetch", () => {
  const url = { ...ORIGIN, "remote get-url -- origin": { rc: 0, out: "git@github.com:o/r\xff\n" } };
  const remote = setup({ reads: url });
  assert.throws(() => ensureCommitsLocal(remote.ports, "repo", ITEM, [O]), Defer);
  assert.ok(!remote.calls.some((call) => call[1] === "fetch"));
  const noisy = { [`origin ${O}`]: { rc: 0, err: "remote: \xff\n", brings: [O] } };
  const fetched = setup({ reads: ORIGIN, fetches: noisy });
  assert.throws(() => ensureCommitsLocal(fetched.ports, "repo", ITEM, [O]), Defer);
  assert.deepEqual(fetched.calls.at(-1), fetchCall(O, 15000));
});

void test("F10.4: the policy blob digest of a commit's own tree", () => {
  const blob = (
    reads: Record<string, Answer>,
    commit: PyJson = O,
    deadline: number | null = null,
  ) => policyBlobOidLocal(setup({ local: [O], reads }).ports, "repo", commit, deadline);
  assert.equal(blob(policy(O)), policyBlobDigest(B1, A1));
  assert.equal(blob(policy(O), O.toUpperCase()), policyBlobDigest(B1, A1));
  const agents = row("100755", "blob", A1.toUpperCase(), "AGENTS.md");
  assert.equal(blob(policy(O, T1, B1, agents)), policyBlobDigest("", A1));
  const wide = "f".repeat(64);
  const tree = row("040000", "tree", T1, ".agents");
  assert.equal(blob(policy(O, T1, wide, tree)), policyBlobDigest(wide, ""));
  assert.equal(blob(policy(O, T1, B1, tree, "")), policyBlobDigest("", ""));
  // A row without its closing NUL is not a row.
  assert.equal(blob(policy(O, T1, B1, tree + agents.slice(0, -1))), policyBlobDigest(B1, ""));
  // `bytes.split()` also splits at a vertical tab and a form feed.
  const spaced = `100755\x0bblob\x0c${A1}\tAGENTS.md\0`;
  assert.equal(blob(policy(O, T1, B1, spaced)), policyBlobDigest("", A1));
  for (const [why, reads, commit] of [
    ["not a commit name", policy(O), "zz"],
    ["not text", policy(O), 7],
    ["a tree", { ...policy(O), [`cat-file -t ${O}`]: { rc: 0, out: "tree\n" } }, O],
    ["no listing", { ...policy(O), [`ls-tree -z ${O} -- .agents AGENTS.md`]: { rc: 128 } }, O],
    [
      "no .agents listing",
      { ...policy(O), [`ls-tree -z ${T1} -- orchestration.md`]: { hang: true } },
      O,
    ],
    [".agents link", policy(O, T1, B1, row("120000", "blob", T1, ".agents")), O],
    ["AGENTS.md link", policy(O, T1, B1, row("120000", "blob", A1, "AGENTS.md")), O],
    [
      "orchestration tree",
      policy(O, T1, B1, tree, row("040000", "tree", B1, "orchestration.md")),
      O,
    ],
    ["short oid", policy(O, T1, B1, row("100644", "blob", "abc", "AGENTS.md")), O],
    ["four fields", policy(O, T1, B1, `100644 blob ${A1} x\tAGENTS.md\0`), O],
    ["non-ASCII name", policy(O, T1, B1, tree + row("100644", "blob", A1, "\xe9")), O],
  ] as const) {
    assert.equal(blob(reads, commit, T0 + 6.25), null, why);
  }
  const timed = setup({ local: [O], reads: policy(O) }, T0 + 6.25);
  policyBlobOidLocal(timed.ports, "repo", O, T0 + 2.25);
  assert.deepEqual(timed.calls[0], [
    "repo",
    "--no-replace-objects",
    "cat-file",
    "-t",
    O,
    2250,
    "1",
  ]);
  const late = setup({ local: [O], reads: policy(O) }, T0 + 6.25);
  policyBlobOidLocal(late.ports, "repo", O);
  assert.deepEqual(late.calls[0]?.slice(-2), [6250, "1"]);
  const gone = setup({ local: [O], reads: policy(O) });
  assert.equal(policyBlobOidLocal(gone.ports, "repo", O, T0), null);
  assert.deepEqual(gone.calls, []);
});

const CHECK: BaseCheck = {
  repoDir: "repo",
  oldTip: O,
  newTip: N,
  head: H,
  reviewedBase: R,
  expectedPolicyBlob: null,
  livePolicyBlob: null,
  item: ITEM,
  adapter: "github",
};
const SAME = { ...policy(O), ...policy(N) };
const ANCESTRY: Record<string, Answer> = {
  [`merge-base --is-ancestor ${O} ${N}`]: { rc: 0 },
  [`merge-base --is-ancestor ${H} ${N}`]: { rc: 1 },
  [`merge-base --all ${N} ${H}`]: { rc: 0, out: `${R}\n` },
};

function invariant(check: Partial<BaseCheck>, reads: Record<string, Answer> = {}, options = {}) {
  const run = setup({ local: [O, N, H], reads: { ...SAME, ...ANCESTRY, ...reads } });
  return { got: isBaseInvariant(run.ports, { ...CHECK, ...check }, options), calls: run.calls };
}

void test("F10.5-F10.8: the range, the anchor and the live blob decide before any git", () => {
  const digest = policyBlobDigest(B1, A1);
  for (const [check, options, reason] of [
    [{ oldTip: "" }, {}, "forge range changed"],
    [{ reviewedBase: null }, {}, "forge range changed"],
    [{}, { requireExpectedPolicyBlob: true }, "receipt lacks a valid policy_blob_oid anchor"],
    [{ expectedPolicyBlob: "" }, {}, "invalid policy_blob_oid anchor"],
    [{ expectedPolicyBlob: digest.toUpperCase() }, {}, "invalid policy_blob_oid anchor"],
    [{ expectedPolicyBlob: digest, livePolicyBlob: 7 }, {}, "target policy changed on base branch"],
  ] as const) {
    const { got, calls } = invariant(check, {}, options);
    assert.deepEqual([got, calls], [[false, reason], []], JSON.stringify(check));
  }
  assert.throws(() => invariant({ head: 7 }), Defer);
});

void test("F10.9-F10.12: the commits, then their policy blobs", () => {
  const digest = policyBlobDigest(B1, A1);
  const other = policyBlobDigest(B2, A1);
  const moved = { ...policy(O), ...policy(N, T2, B2) };
  for (const [check, reads, reason] of [
    [{ head: Y }, {}, "moved target commit could not be fetched"],
    [
      {},
      { [`cat-file -t ${N}`]: { rc: 0, out: "blob\n" } },
      "target policy blob could not be verified",
    ],
    [{ expectedPolicyBlob: other }, {}, "receipt policy_blob_oid does not match original base tip"],
    [{}, moved, "target policy changed on base branch"],
    [{ livePolicyBlob: other }, {}, "target policy changed on base branch"],
    [{ expectedPolicyBlob: digest, livePolicyBlob: digest }, {}, null],
  ] as const) {
    const { got } = invariant(check, reads);
    assert.deepEqual(got, reason === null ? [true, ""] : [false, reason], JSON.stringify(check));
  }
});

void test("F10.13-F10.17: the same tip, then ancestry and the merge base under the deadline", () => {
  // The last policy read spends what is left of the deadline, so ancestry finds it expired.
  const sub = row("100644", "blob", B1, "orchestration.md");
  const late = {
    ...policy(N, T2, B1),
    [`ls-tree -z ${T2} -- orchestration.md`]: { rc: 0, out: sub, cost: 0.5 },
  };
  const same = invariant({ newTip: O.toUpperCase() });
  assert.deepEqual(same.got, [true, ""]);
  assert.ok(!same.calls.some((call) => call.includes("merge-base")));
  for (const [reads, options, reason] of [
    [{ [`merge-base --is-ancestor ${O} ${N}`]: { rc: 1 } }, {}, "target branch was force-pushed"],
    [
      { [`merge-base --is-ancestor ${H} ${N}`]: { rc: 0 } },
      {},
      "PR head is already contained in target branch",
    ],
    [late, { deadline: T0 + 0.5 }, "wait-checks budget expired"],
    [{}, { deadline: T0 }, "target policy blob could not be verified"],
    [
      { [`merge-base --all ${N} ${H}`]: { rc: 0, out: `${X}\n` } },
      {},
      "merge-base changed on target branch",
    ],
    [
      { [`merge-base --all ${N} ${H}`]: { rc: 0, out: `${R}\n${X}\n` } },
      {},
      "merge-base changed on target branch",
    ],
    [{ [`merge-base --all ${N} ${H}`]: { rc: 1 } }, {}, "merge-base changed on target branch"],
    [{}, {}, null],
  ] as const) {
    const { got } = invariant({}, reads, options);
    assert.deepEqual(got, reason === null ? [true, ""] : [false, reason], JSON.stringify(reads));
  }
  // The second ancestry step times out as the deadline passes, so the merge base gets no time.
  const slow = {
    [`merge-base --is-ancestor ${O} ${N}`]: { rc: 0, cost: 0.5 },
    [`merge-base --is-ancestor ${H} ${N}`]: { rc: 1, cost: 0.5 },
  };
  const { got, calls } = invariant({}, slow, { deadline: T0 + 0.75 });
  assert.deepEqual(got, [false, "merge-base changed on target branch"]);
  assert.deepEqual(
    calls.filter((call) => call.includes("merge-base")).map((call) => call.at(-2)),
    [750, 250],
  );
});
