// Differential tests for the X2 fact reader (`gather`, `_resolve_target`, `_gather`: T-G1-T-G13) against
// the Python oracle in `target-gather-oracle.process.test.ts`: one flip per row and a random corpus.
import assert from "node:assert/strict";
import { test } from "node:test";

import fc from "fast-check";

import type { Json, JsonObject } from "./entry.ts";
import { canon } from "./policy-oracle.process.test.ts";
import { sha } from "./preflight-oracle.process.test.ts";
import type { GitAnswer } from "./target-check-oracle.process.test.ts";
import { local, python, stackSized } from "./target-gather-oracle.process.test.ts";
import type { GatherCell, Op, PolicyCell } from "./target-gather-oracle.process.test.ts";

const pick = <T>(...values: T[]) => fc.constantFrom(...values);
const [B, H, T, F, M, O] = [sha("b"), sha("a"), sha("c"), sha("d"), sha("e"), sha("f")];
const ORIGIN = "refs/remotes/origin/";
const ok = (text: string): GitAnswer => [0, `${text}\n`];
const NO: GitAnswer = [1, ""];
const VALID: PolicyCell = {
  errors: [],
  invalid_fields: [],
  source_rel: ".agents/orchestration.md",
  fields: {},
  parsed: { "Repo-name": "o/r" },
  warnings: [],
  skill_hold: null,
};
const GIT: Record<string, GitAnswer> = {
  "rev-parse HEAD^{commit}": ok(H),
  [`rev-parse ${H}^{commit}`]: ok(H),
  [`rev-parse ${B}^{commit}`]: ok(B),
  [`rev-parse ${F}^{commit}`]: ok(F),
  [`rev-parse ${O}^{commit}`]: ok(O),
  remote: ok("origin"),
  [`symbolic-ref --quiet ${ORIGIN}HEAD`]: ok(`${ORIGIN}main`),
  [`rev-parse ${ORIGIN}main^{commit}`]: ok(T),
  [`rev-parse ${ORIGIN}next^{commit}`]: ok(O),
  [`merge-base --all ${T} ${H}`]: ok(M),
  [`merge-base --all ${O} ${H}`]: ok(M),
  [`merge-base --all ${F} ${H}`]: ok(M),
  [`merge-base --all ${B} ${H}`]: ok(B),
  [`merge-base --is-ancestor ${H} ${T}`]: NO,
  [`merge-base --is-ancestor ${B} ${T}`]: [0, ""],
  [`merge-base --is-ancestor ${B} ${H}`]: [0, ""],
  [`merge-base --is-ancestor ${B} ${F}`]: [0, ""],
  "config --bool --get remote.origin.promisor": NO,
  "rev-parse --is-shallow-repository": ok("false"),
};
const UNSOURCED: PolicyCell = {
  errors: [],
  invalid_fields: [],
  fields: {},
  parsed: { "Repo-name": "o/r" },
  warnings: [],
  skill_hold: null,
};
const CELL: GatherCell = {
  a: { head: H, ref: "" },
  root: "/repo",
  assets: {},
  state: null,
  git: GIT,
  ls_remote: {},
  policy: { [T]: VALID, [F]: VALID, [O]: VALID },
  forge_state: null,
  forge_remotes: [],
};
type Change = Omit<Partial<GatherCell>, "git"> & { git?: Record<string, GitAnswer | undefined> };
const gather = (change: Change = {}, a: Record<string, Json> = {}): Op => {
  const merged = Object.entries({ ...GIT, ...change.git });
  const git = Object.fromEntries(
    merged.filter((entry): entry is [string, GitAnswer] => entry[1] !== undefined),
  );
  return ["gather", { ...CELL, ...change, git, a: { ...CELL.a, ...a } }];
};
const policy = (cell: Partial<PolicyCell>, tip = T) => ({
  policy: { [tip]: { ...VALID, ...cell } },
});
const invalid = (fields: readonly string[], errors = ["High risk: bad"]) =>
  policy({ errors, invalid_fields: fields, parsed: { "Repo-name": "o/r", "High risk": [] } });
const raise = (name: string, message = "boom") => ({ policy: { [T]: { raise: name, message } } });
const STATE = { repo: "o/r", target: "o/r#7", base: F, base_ref: "main", head: H };
const forged = (data: Json, a: Record<string, Json> = {}) =>
  gather({ forge_state: data }, { forge_state: "/state.json", ...a });
/** The flips built to reach a defer: inputs Python cannot type-check and remote bytes it cannot decode. */
const NON_ASCII_FIELD = gather(policy({ errors: ["e"], invalid_fields: ["é"] }));
const NUMBER_TARGET = gather({ state: { ...STATE, target: 5 } });
const NUMBER_BASE_REF = gather({ state: { ...STATE, base_ref: 5 } });
const UNDECODABLE_REMOTE = gather({ git: { remote: "<undecodable>" } });
const NUMBER_PROD_REMOTE = gather({ assets: { preferences: { prod_remote: 5 } } });
const advertised = (out: string | undefined) =>
  gather({
    git: { [`symbolic-ref --quiet ${ORIGIN}HEAD`]: undefined },
    ls_remote: out === undefined ? {} : { origin: out },
  });
const TWO = { remote: ok("origin\nup") };
const TO_UP = { ...VALID, parsed: { "Prod-remote": "up" } };
const REDIRECT = { [T]: TO_UP, [O]: TO_UP };
const UP = {
  [`symbolic-ref --quiet refs/remotes/up/HEAD`]: ok("refs/remotes/up/main"),
  [`rev-parse refs/remotes/up/main^{commit}`]: ok(O),
};

const HEAD_FLIPS: Op[] = [
  gather(),
  gather({}, { head: null }),
  gather({}, { head: 5 }),
  gather({}, { head: "HEAD" }),
  gather({ git: { "rev-parse HEAD^{commit}": undefined } }, { head: "HEAD" }),
  gather({}, { head: "" }),
  gather({}, { head: "zz" }),
  gather({}, { head: H.toUpperCase() }),
  gather({}, { head: O.replace("f", "9") }),
  gather({ git: { [`cat-file -t ${sha("9")}`]: ok("tree") } }, { head: sha("9") }),
  gather({ git: { [`cat-file -t ${sha("9")}`]: ok("blob") } }, { head: sha("9").toUpperCase() }),
  gather({ git: { [`cat-file -t ${sha("9")}`]: ok("commit") } }, { head: sha("9") }),
  gather({ git: { [`cat-file -t ${sha("9")}`]: [0, " tree \n"] } }, { head: sha("9") }),
];
const BASE_FLIPS: Op[] = [
  gather({}, { base: B }),
  gather({}, { base: B.toUpperCase() }),
  gather({}, { base: "HEAD" }),
  gather({}, { base: "" }),
  gather({}, { base: "nope" }),
  gather({}, { base: 7 }),
  gather({ git: { [`merge-base --all ${B} ${H}`]: undefined } }, { base: B }),
  gather({ git: { [`merge-base --all ${B} ${H}`]: ok(`${B}\n${M}`) } }, { base: B }),
  gather(
    {
      git: { [`merge-base --all ${B} ${H}`]: NO, "rev-parse --is-shallow-repository": ok("true") },
    },
    { base: B },
  ),
  gather(
    {
      git: { [`merge-base --all ${B} ${H}`]: NO, "rev-parse --is-shallow-repository": [1, "true"] },
    },
    { base: B },
  ),
  gather({ git: { [`merge-base --is-ancestor ${B} ${T}`]: NO } }, { base: B }),
  gather({ git: { [`merge-base --is-ancestor ${B} ${H}`]: NO } }, { base: B }),
  gather(
    {
      git: {
        [`merge-base --is-ancestor ${B} ${T}`]: NO,
        [`merge-base --is-ancestor ${B} ${H}`]: NO,
      },
    },
    { base: B },
  ),
  gather({}, { base: B, head: "" }),
  gather({ git: { [`merge-base --all ${T} ${H}`]: ok(`${M}\n${B}`) } }),
  gather({ git: { [`merge-base --all ${T} ${H}`]: [0, "not a sha\n"] } }),
  gather({ git: { [`merge-base --all ${T} ${H}`]: undefined } }),
];
const TIP_FLIPS: Op[] = [
  gather({ git: { [`merge-base --is-ancestor ${H} ${T}`]: [0, ""] } }),
  gather({ git: { [`merge-base --is-ancestor ${H} ${T}`]: [0, ""] }, ...invalid(["High risk"]) }),
  gather({ git: { [`rev-parse ${ORIGIN}main^{commit}`]: ok(H) } }),
  gather({ git: { [`rev-parse ${ORIGIN}main^{commit}`]: undefined } }),
  gather({ git: { [`rev-parse ${ORIGIN}main^{commit}`]: ok("main") } }),
  gather({ git: { [`rev-parse ${ORIGIN}main^{commit}`]: ok(T.toUpperCase()) } }),
  gather({ git: { [`symbolic-ref --quiet ${ORIGIN}HEAD`]: ok("refs/remotes/up/main") } }),
  gather({ git: { [`symbolic-ref --quiet ${ORIGIN}HEAD`]: ok(ORIGIN) } }),
  gather({ git: { [`symbolic-ref --quiet ${ORIGIN}HEAD`]: [1, `${ORIGIN}main\n`] } }),
  gather({ git: { [`symbolic-ref --quiet ${ORIGIN}HEAD`]: ok("refs/remotes/upstream/main") } }),
  gather({ git: { [`symbolic-ref --quiet ${ORIGIN}HEAD`]: ok(`${ORIGIN}next`) } }),
  advertised(`ref: refs/heads/main\tHEAD\n${T}\tHEAD\n`),
  advertised(`ref: refs/heads/main\tHEAD\n${O}\tHEAD\n`),
  advertised(`ref: refs/heads/next\tHEAD\n${O.toUpperCase()}\tHEAD\n`),
  advertised(`ref: refs/heads/main\tHEAD\nnot-a-sha\tHEAD\n`),
  advertised(`ref: refs/heads/main\tHEAD\r\n${F}\tHEAD\r\n`),
  advertised(`ref: refs/heads/main\tHEAD\n`),
  advertised(`ref: refs/heads/\tHEAD\n${T}\tHEAD\n`),
  advertised(`${T}\tHEAD\nref: refs/heads/main\tHEAD\n`),
  advertised(`ref: refs/heads/main\tHEAD\n${T}\tHEAD\nextra\n`),
  advertised(undefined),
];
const POLICY_FLIPS: Op[] = [
  gather({ policy: {} }),
  gather({ policy: {}, git: { "config --bool --get remote.origin.promisor": ok("true") } }),
  gather({ policy: {}, git: { "config --bool --get remote.origin.promisor": ok("false") } }),
  gather({ policy: {}, git: { "config --bool --get remote.origin.promisor": [1, "true\n"] } }),
  gather(invalid(["Prod", "High risk"])),
  gather(invalid(["Models"], ["Models: bad", "Review-options.post_cap_fix_review: bad"])),
  gather(invalid(["High risk"], ["x Review-options.post_cap_fix_review"])),
  gather(invalid([], ["Skill-version: bad"])),
  gather(invalid([], ["x".repeat(200)])),
  gather(invalid([""])),
  gather({
    policy: { [T]: { ...UNSOURCED, errors: ["e"], invalid_fields: [""] } },
  }),
  gather({ ...invalid(["High risk"]) }, { text_only: true }),
  gather(
    policy({
      errors: ["e"],
      invalid_fields: ["Review-options"],
      fields: { "Review-options": "y".repeat(200) },
    }),
    { text_only: true },
  ),
  gather(policy({ errors: ["e"], invalid_fields: ["X"], fields: { "Review-options": "z" } }), {
    text_only: "yes",
  }),
  gather(policy({ errors: ["e"], invalid_fields: ["X"], fields: { "Review-options": "z" } }), {
    text_only: true,
  }),
  gather(policy({ errors: ["e"], invalid_fields: [], fields: { "Review-options": "z" } }), {
    text_only: true,
  }),
  gather(policy({ warnings: ["w1", "w2"], skill_hold: "update the skill" })),
  gather(policy({ parsed: { a: 1, X: 2, "Prod-remote": "origin" }, invalid_fields: ["X"] })),
  NON_ASCII_FIELD,
  gather(raise("TimeoutError", "wait-checks budget expired")),
  gather(raise("TimeoutError", "t".repeat(130))),
  gather(raise("RuntimeError")),
  gather(raise("OSError", "x".repeat(121))),
  gather(raise("LookupError", "")),
];
const STATE_FLIPS: Op[] = [
  forged({ head: H, target: "", base_ref: "main", base: F }),
  forged({ head: H, target: "", base_ref: "main", base: F.toUpperCase() }),
  forged({ head: H, target: "", base_ref: "main", base: "nope" }),
  forged({ head: H, target: "", base_ref: "main", base: 5 }),
  forged({ head: H, target: "", base_ref: "next" }),
  forged({ head: H, target: "", base_ref: "", base: F }),
  forged({ head: H, target: "", base_ref: 3, base: F }),
  forged({ head: B, target: "", base_ref: "main", base: F }),
  forged({ target: "", base_ref: "main", base: F }, { head: "" }),
  forged({ target: "", base_ref: "main", base: F }, { head: "", _coordinates: true }),
  forged({ head: H, target: "o/r#7", base_ref: "main", base: F }),
  forged({ head: H, target: "o/r#7", base_ref: "main", base: F }, { ref: "o/r#7" }),
  forged({ head: H, base_ref: "main", base: F }),
  forged("<invalid>"),
  forged([1]),
  forged(null),
  forged({ head: H, target: "", base_ref: "main", base: F }, { forge_state: "" }),
  forged({ head: H, target: "", base_ref: "main", base: F }, { forge_state: 4 }),
  forged({ head: H, target: "", base_ref: "main", base: F }, { _coordinates: true }),
  forged({ head: H, target: "", base_ref: "main", base: "nope" }, { _coordinates: true }),
  forged({ head: H, target: "", base_ref: "main", base: F }, { _coordinates: [] }),
  gather({ state: STATE }),
  gather({ state: STATE }, { _coordinates: [B, H] }),
  gather({ state: STATE, git: { [`merge-base --is-ancestor ${H} ${F}`]: [0, ""] } }),
  gather({
    state: STATE,
    git: {
      [`merge-base --is-ancestor ${H} ${F}`]: [0, ""],
      [`rev-parse ${ORIGIN}main^{commit}`]: ok(F),
    },
  }),
  gather({ state: { ...STATE, base: B } }),
  gather({ state: { ...STATE, base_ref: "" } }),
  gather({ state: { ...STATE, base_ref: "" } }, { _coordinates: true }),
  gather({
    state: { ...STATE, base_ref: "" },
    git: { [`merge-base --is-ancestor ${H} ${T}`]: [0, ""] },
  }),
  gather({ state: { ...STATE, target: "" } }, { ref: "x/y#2" }),
  NUMBER_TARGET,
  NUMBER_BASE_REF,
  gather({ state: {} }, { forge_state: "/state.json" }),
  gather({ state: STATE, forge_remotes: ["origin"] }),
  gather({ state: STATE, forge_remotes: ["up", "origin"], git: TWO }),
  gather({ state: STATE, forge_remotes: ["up"], git: { ...TWO, ...UP } }),
  gather({ state: STATE, forge_remotes: { raise: "RuntimeError", message: "no url" } }),
  gather({ forge_remotes: ["origin"] }, { ref: "o/r#7" }),
  gather({}, { ref: "PR-7" }),
  gather({}, { ref: 5 }),
];
const REMOTE_FLIPS: Op[] = [
  gather({ git: TWO }),
  gather({ git: { remote: ok("up\nfork") } }),
  gather({ git: { remote: ok("up"), ...UP } }),
  gather({ git: { remote: [0, ""] } }),
  gather({ git: { remote: [0, "\n\n"] } }),
  gather({ git: { remote: [128, "fatal\n"] } }),
  gather({ git: { remote: [127, "No such file"] } }),
  gather({ git: { remote: [124, "git timed out"] } }),
  gather({ git: { remote: [1, ""] }, assets: { preferences: { prod_remote: "up" } } }),
  UNDECODABLE_REMOTE,
  gather({ git: { remote: [0, "origin\r\nup\r\n"], ...UP } }),
  gather({ git: { remote: [0, "origin\rup\r"], ...UP } }),
  gather({ git: { remote: [0, "\ufefforigin\n"] } }),
  gather({ git: { ...TWO, ...UP }, assets: { preferences: { prod_remote: "up" } } }),
  gather({ assets: { preferences: { prod_remote: "gone" } } }),
  gather({ assets: { preferences: { prod_remote: null } } }),
  NUMBER_PROD_REMOTE,
  gather({ assets: { preferences: { prod_remote: "" } } }),
  gather({ git: { ...TWO, ...UP }, ...policy({ parsed: { "Prod-remote": "up" } }) }),
  gather({
    git: { ...TWO, ...UP },
    policy: {
      [T]: { ...VALID, parsed: { "Prod-remote": "up" } },
      [O]: { ...VALID, parsed: { "Prod-remote": "up" } },
    },
  }),
  gather({ git: TWO, ...policy({ parsed: { "Prod-remote": "up" } }) }),
  gather({
    git: { ...TWO, ...UP },
    policy: { [T]: { ...VALID, parsed: { "Prod-remote": "up" } } },
  }),
  gather(policy({ parsed: { "Prod-remote": "gone" } })),
  gather({ git: { ...TWO, ...UP, [`merge-base --all ${T} ${H}`]: NO }, policy: REDIRECT }),
];

const tipArb = pick<Change["git"]>(
  {},
  { [`rev-parse ${ORIGIN}main^{commit}`]: undefined },
  { [`rev-parse ${ORIGIN}main^{commit}`]: ok(H) },
  { [`merge-base --is-ancestor ${H} ${T}`]: [0, ""] },
  { [`merge-base --all ${T} ${H}`]: NO },
  { [`symbolic-ref --quiet ${ORIGIN}HEAD`]: undefined },
  { [`merge-base --is-ancestor ${B} ${T}`]: NO },
  { [`merge-base --is-ancestor ${B} ${H}`]: NO },
  { [`merge-base --all ${B} ${H}`]: NO, "rev-parse --is-shallow-repository": ok("true") },
  { "config --bool --get remote.origin.promisor": ok("true") },
);
const remoteArb = pick<Change["git"]>(
  {},
  TWO,
  { ...TWO, ...UP },
  { remote: [0, ""] },
  { remote: ok("up"), ...UP },
);
const policyArb = pick<GatherCell["policy"]>(
  CELL.policy,
  {},
  { [T]: { ...VALID, parsed: { "Prod-remote": "up" } }, [O]: VALID },
  {
    [T]: { ...VALID, parsed: { "Prod-remote": "up" } },
    [O]: { ...VALID, parsed: { "Prod-remote": "up" } },
  },
  { [T]: { ...VALID, errors: ["High risk: bad"], invalid_fields: ["High risk"] }, [O]: VALID },
  { [T]: { ...VALID, errors: ["e"], fields: { "Review-options": "r".repeat(170) } }, [O]: VALID },
  { [T]: { ...VALID, warnings: ["w"], skill_hold: "hold" }, [O]: VALID },
  { [T]: { raise: "TimeoutError", message: "wait-checks budget expired" } },
  { [T]: { raise: "RuntimeError", message: "boom" } },
);
const argsArb = fc.record({
  head: pick<Json>(H, "", "HEAD", null, "zz", sha("9")),
  base: pick<Json>(null, B, "", "HEAD", "nope"),
  ref: pick<Json>("", "o/r#7"),
  text_only: pick<Json>(false, true),
  forge_state: pick<Json>(null, "/state.json"),
  _coordinates: pick<Json>(null, true),
});
const stateArb = pick<JsonObject | null>(null, null, STATE, { ...STATE, base_ref: "next" }, {});
const forgeArb = pick<Json>(null, { head: H, target: "", base_ref: "main", base: F }, "<invalid>");
const cellArb = fc
  .record({
    tip: tipArb,
    remotes: remoteArb,
    policy: policyArb,
    a: argsArb,
    state: stateArb,
    forge: forgeArb,
    matches: pick<readonly string[]>([], ["origin"], ["up"], ["origin", "up"]),
    preferred: pick<JsonObject>(
      {},
      { preferences: { prod_remote: "up" } },
      { preferences: { prod_remote: "gone" } },
    ),
    shape: pick<Change["git"]>({}, { [`cat-file -t ${sha("9")}`]: ok("tree") }),
    advertise: pick<Record<string, string>>(
      {},
      { origin: `ref: refs/heads/next\tHEAD\n${O}\tHEAD\n` },
    ),
  })
  .map((r): Op =>
    gather(
      {
        git: { ...r.tip, ...r.remotes, ...r.shape },
        policy: r.policy,
        state: r.state,
        forge_state: r.forge,
        forge_remotes: r.matches,
        assets: r.preferred,
        ls_remote: r.advertise,
      },
      r.a,
    ),
  );

const DEFERS = new Set(
  [NON_ASCII_FIELD, NUMBER_TARGET, NUMBER_BASE_REF, UNDECODABLE_REMOTE, NUMBER_PROD_REMOTE].map(
    (op) => JSON.stringify(op),
  ),
);

/** Defers the port takes on purpose, in the flips built for them; a value elsewhere decides nothing. */
const tolerated = (op: Op, expected: unknown) =>
  canon(expected).startsWith('["crash"') || DEFERS.has(JSON.stringify(op));

/** A failed or timed-out `git remote` must defer: Python reads it as no remotes, with no deadline. */
const remoteFails = ([, cell]: Op) => {
  const answer = cell.git["remote"];
  return Array.isArray(answer) && answer[0] !== 0;
};

void test("the gate target fact reader matches the Python oracle", () => {
  const ops: Op[] = [
    ...HEAD_FLIPS,
    ...BASE_FLIPS,
    ...TIP_FLIPS,
    ...POLICY_FLIPS,
    ...STATE_FLIPS,
    ...REMOTE_FLIPS,
    ...fc.sample(cellArb, { numRuns: 2000, seed: 617_80 }),
  ].map((op) => JSON.parse(JSON.stringify(op)) as Op);
  const expected = python(ops);
  let deferred = 0;
  for (const [index, op] of ops.entries()) {
    const actual = local(op);
    if (remoteFails(op)) {
      assert.equal(canon(actual), '["defer"]', JSON.stringify(op));
      continue;
    }
    if (canon(actual) === '["defer"]') {
      deferred++;
      assert.ok(tolerated(op, expected[index]), JSON.stringify(op));
      continue;
    }
    assert.equal(canon(actual), canon(expected[index]), JSON.stringify(op));
  }
  assert.ok(deferred < ops.length * 0.05, `${deferred} of ${ops.length} deferred`);
  const oracle = JSON.stringify(expected);
  for (const kind of [
    "default",
    "fetch",
    "head",
    "unreadable",
    "stale",
    "moved",
    "no-remote",
    "remote",
  ])
    assert.ok(oracle.includes(`"kind":"${kind}"`), kind);
  for (const text of [
    '"timed_out":true',
    "target facts timed out (wait-checks budget expired)",
    "target facts are unreadable (RuntimeError: boom)",
    "target facts are unreadable (RuntimeError: no url)",
    "--base is empty",
    "--base nope is not a commit in this checkout",
    "have no unique merge base; run git -C /repo fetch --unshallow",
    "--head is empty",
    "is a tree, not a commit",
    "git -C /repo -c remote.origin.partialclonefilter= fetch --refetch origin main",
    "repair High risk, Prod in repo policy",
    'set Review-options.post_cap_fix_review to \\"never\\" or \\"once\\" on the target and retry',
    "repair live base policy: Skill-version: bad",
    "repair .agents/orchestration.md in repo policy",
    "repair unreadable file in repo policy",
    "…",
    "update the skill",
    "local origin/main differs from the target tip",
    "head already in target main of origin",
    "rerun with --adapter github to read the live base branch",
    '"cap_policy":{"Repo-name":"o/r"}',
    `"${F}",[`,
    '["forge","o/r","origin\\nup"]',
    '["read","/state.json"]',
    '["ls-remote","origin"]',
    "(its Prod-remote chose up)",
    "preferences.prod_remote gone is absent, skipping it",
  ])
    assert.ok(oracle.includes(text), text);
});

void test("--forge-state text JSON.parse reads unlike Python defers; text Python cannot read is no state", () => {
  const body = `{"head":"${H}","target":"","base_ref":"main","base":"${F}"`;
  const state = (file: Json, path = "/state.json") =>
    forged(file, { forge_state: path, _coordinates: true });
  const text = (tail: string, lead = "") => state({ $json: `${lead}${body}${tail}}` });
  const deep = (depth: number) => `,"n":${"[".repeat(depth)}${"]".repeat(depth)}`;
  const differ: Op[] = [
    text(',"n":NaN'),
    text(',"n":-Infinity'),
    text(',"base_ref":"main"'),
    text(',"n":1.0'),
    text(',"n":1e0'),
    text(',"n":123456789012345678901'),
    text(deep(300)),
    state({ $json: `${body}}` }, "~automation/state.json"),
    text(deep(100_000)),
  ];
  const same: Op[] = [
    text(""),
    state({ $json: `${body}}` }, "~/state.json"),
    text("", "\ufeff"),
    state({ $bytes: Buffer.from(`${body},"n":"\xff"}`, "latin1").toString("hex") }),
    state({ raise: "OSError", message: "gone" }),
    state({ raise: "TypeError", message: "boom" }),
    state({ raise: "RuntimeError", message: "boom" }),
  ];
  const expected = python([...differ, ...same]).map((want) => JSON.stringify(want));
  const used = `"${F}",[`;
  for (const [at, op] of differ.entries()) {
    const want = expected[at] ?? "";
    // Python reads every state but the deepest: on the 8 MiB stack, its RecursionError is no state.
    assert.equal(want.includes(used), at < differ.length - 1, want);
    assert.deepEqual(local(op), ["defer"], want);
  }
  for (const [at, op] of same.entries()) {
    const want = expected[differ.length + at] ?? "";
    assert.equal(canon(local(op)), canon(JSON.parse(want)), want);
  }
  // Python 3.14 reads the deepest state on a larger stack, and 3.12 and 3.13 never read it: where
  // Python stops depends on the host, so it defers.
  const roomy = JSON.stringify(python([differ.at(-1)], 64 << 20)[0]);
  assert.equal(roomy.includes(used), stackSized(), roomy);
  const [read, home, bom, bytes, gone, bug, runtime] = expected.slice(differ.length);
  assert.ok([read, home].every((want) => (want ?? "").includes(used)));
  assert.ok((home ?? "").includes('["read","/home/oracle/state.json"]'));
  assert.ok([bom, bytes, gone].every((want) => !(want ?? "").includes(used)));
  assert.ok((bug ?? "").includes("target facts are unreadable (TypeError: boom)"));
  assert.ok((runtime ?? "").includes("target facts are unreadable (RuntimeError: boom)"));
});
