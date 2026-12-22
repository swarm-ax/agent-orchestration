// Differential tests for the landing policy against the Python oracle in `policy-oracle.process.test.ts`
// (cases L3.1-L3.17, L3.N1-L3.N5): one flip per condition, a random corpus, and the repository name
// helpers.
import assert from "node:assert/strict";
import { test } from "node:test";

import fc from "fast-check";

import type { ForgeRange, Json, JsonObject } from "./entry.ts";
import { canon, local, python, root } from "./policy-oracle.process.test.ts";
import type { Bundle, Cell, Op } from "./policy-oracle.process.test.ts";

const sha = (char: string) => char.repeat(40);
const pick = <T>(...values: T[]) => fc.constantFrom(...values);
/** `common` three times in four, else one of `rare`. */
const mostly = <T>(common: T, ...rare: T[]) =>
  fc.oneof({ weight: 3, arbitrary: fc.constant(common) }, { weight: 1, arbitrary: pick(...rare) });
const flag = (name: string, value: string | undefined) =>
  value === undefined ? [] : [name, value];

type Argv = {
  ref?: string;
  now?: string;
  repoName?: string | undefined;
  base?: boolean;
  plan?: boolean;
  source?: readonly string[];
  operation?: string | undefined;
  attestation?: string | undefined;
};
const argv = (o: Argv): string[] => [
  "land-check",
  "--ref",
  o.ref ?? "PR-1",
  "--risk",
  "low",
  "--repo",
  root,
  "--now",
  o.now ?? NOW,
  ...flag("--repo-name", o.repoName),
  ...(o.base === true ? ["--base", sha("b")] : []),
  ...(o.plan === true ? ["--plan"] : []),
  ...(o.source ?? []),
  ...flag("--operation", o.operation),
  ...flag("--attestation", o.attestation),
];

const NOW = "2026-12-21T10:00:00Z";
const STATE: ForgeRange = {
  repo: "github.com/o/r",
  target: "github.com/o/r#12",
  base: sha("c"),
  base_ref: "main",
  head: sha("a"),
};
const FORGE = ["--forge-state", "state.json", "--target", STATE.target];
const GITHUB = ["--adapter", "github", "--target", STATE.target];
const ATTESTED = { signal: "status:review/cross-family/12", head: sha("a"), target: STATE.target };
const STATUS = { "Review-signal": "status:review/cross-family/<PR>" };
// The same policy key as the forge item, spelled another way, and an item of another forge.
const OWNED = "github.com:443/O/R.git#12";
const OTHER = "gitlab.example/o/r#12";
const ROW = { repo: "repo-a", ref: "PR-1" };
const legacy = (refs: Json) => ({ preferences: { review: { legacy_item_refs: refs } } });
const BASE: Cell = {
  item: { repo: STATE.repo, itemId: "12" },
  state: STATE,
  infer: null,
  tip: null,
  a: {},
  raw: {},
  view: {},
  parsed: {},
  invalid: false,
  identity: { "Repo-name": "repo-a" },
  admission: null,
  bundle: null,
  project: { "Repo-name": "repo-p" },
  worktree: [0, "true\n"],
  log_repo: "repo-l",
  checkout: [["repo-a"], []],
  rows: [],
  owners: [],
  risk: false,
  options: { cross_family_high_risk: false, scoped_cross_family_requirement: null },
  detection: true,
  read: STATE,
  files: { "att.json": ATTESTED, "label.json": { ...ATTESTED, signal: "label:approved" } },
};

type Flip = readonly [Argv, Partial<Cell>];
const SCOPED = { harnesses: { codex: legacy({}) } };
const PENDING = (needs: Json, kind = "preferred-review") => ({ followups: [{ kind, needs }] });
const UNNAMED = { identity: {}, bundle: null };
const CROSS = { cross_family_high_risk: true, scoped_cross_family_requirement: null };

/** A passing cell and one flip per condition of L3. */
const FLIPS: Flip[] = [
  [{}, {}],
  [{}, { view: PENDING("x"), raw: SCOPED }],
  [{}, { view: PENDING("!x", "resume"), raw: SCOPED }],
  [{}, { view: PENDING("x", "resume"), raw: SCOPED }],
  [{}, { view: PENDING(5), raw: SCOPED }],
  [{}, { view: PENDING([]), raw: SCOPED }],
  [{}, { view: PENDING(" !x", "resume"), raw: SCOPED }],
  [{ repoName: " repo-z " }, {}],
  [{ ref: " " }, {}],
  [{ ref: "/tmp/x y/" }, { rows: ["repo-r"] }],
  [{ source: FORGE }, { raw: SCOPED }],
  [{ source: FORGE }, { raw: { harnesses: { codex: legacy(null) } } }],
  [{ source: FORGE }, { raw: { harnesses: { codex: "x" } } }],
  [{}, { view: { preferences: { review: { signal: "bogus" } } } }],
  [{ source: FORGE }, { parsed: STATUS }],
  [{ repoName: "bad/name" }, {}],
  [{ repoName: " repo-a " }, {}],
  [{ repoName: "" }, {}],
  [{ repoName: "." }, {}],
  [
    { plan: true },
    { admission: "resolve the alias switch", bundle: { resolved: null, conflict: true } },
  ],
  [{}, { admission: "resolve the alias switch", bundle: { resolved: null, conflict: true } }],
  [
    { plan: true },
    { admission: "resolve the alias switch", bundle: { resolved: "x", conflict: false } },
  ],
  [{}, { admission: "" }],
  [{}, { ...UNNAMED, bundle: { resolved: "repo-b", conflict: false } }],
  [{ repoName: "repo-a" }, { ...UNNAMED, worktree: [128, ""] }],
  [{ repoName: "repo-a" }, { ...UNNAMED, worktree: [0, "false\n"] }],
  [{ repoName: "repo-a" }, UNNAMED],
  [{}, { rows: "<oserror>" }],
  [{ base: true }, { rows: "<valueerror>" }],
  [{ source: FORGE }, { rows: ["repo-r"], parsed: STATUS }],
  [
    {},
    { rows: ["old-a"], view: { preferences: { ledger: { repo_aliases: { "old-a": "repo-a" } } } } },
  ],
  [{ repoName: "repo-z" }, {}],
  [
    { repoName: "repo-z" },
    { view: { preferences: { ledger: { repo_aliases: { "repo-z": "repo-a" } } } } },
  ],
  [{}, { identity: {}, log_repo: "repo-l", checkout: [[], ["repo-i"]] }],
  [{}, { identity: {}, log_repo: null }],
  [{ source: FORGE }, { raw: legacy(null) }],
  [{ source: FORGE }, { raw: legacy("x") }],
  [{ source: FORGE }, { raw: legacy({ [OWNED]: ROW }), owners: null }],
  [{ source: FORGE }, { raw: legacy({ [OWNED]: ROW }), owners: [OWNED] }],
  [{ source: FORGE }, { raw: legacy({ [OWNED]: { ...ROW, repo: "repo-q" } }), owners: [OWNED] }],
  [{ source: FORGE }, { raw: legacy({ [OTHER]: { ...ROW, repo: "repo-q" } }), owners: [OTHER] }],
  [{}, { invalid: true }],
  [{}, { view: { preferences: { review: { cross_family_high_risk: "bogus" } } } }],
  [{}, { view: { preferences: { review: { cross_family_high_risk: null } } } }],
  [{}, { view: { preferences: { review: { cross_family_high_risk: "strict" } } } }],
  [
    {},
    {
      view: { preferences: { review: { cross_family_high_risk: 1 } } },
      options: { ...BASE.options, scoped_cross_family_requirement: "strict" },
    },
  ],
  [
    {},
    {
      view: { preferences: { review: { cross_family_high_risk: 1 } } },
      parsed: { "Review-options": { cross_family_high_risk: false } },
    },
  ],
  [{}, { options: CROSS, risk: "pass the current --base and --head to classify changed paths" }],
  [{}, { options: CROSS, risk: true }],
  [{}, { risk: "pass the current --base and --head to classify changed paths" }],
  [{}, { view: { preferences: { landing: { merge_queue: "bogus" } } } }],
  [
    {},
    {
      view: { preferences: { landing: { merge_queue: "bogus" } } },
      a: { _observed_landing: true },
    },
  ],
  [{ source: GITHUB, operation: "merge" }, { detection: null }],
  [{ source: GITHUB }, { detection: null }],
  [{ source: GITHUB }, { parsed: { "Merge-queue": "on" }, detection: true }],
  [{ base: true }, { identity: { "Repo-name": "repo-a" } }],
  [{ source: FORGE }, { identity: {} }],
  [{}, { identity: {}, infer: [sha("c"), sha("a")], tip: sha("e") }],
  [{}, { identity: {}, infer: [sha("c"), sha("a")], tip: sha("e"), project: "<error>" }],
  [{}, { identity: { "Repo-name": "repo-a" }, infer: [sha("c"), sha("a")], tip: sha("e") }],
  [{}, { identity: { "Repo-name": "" }, infer: [null, null], tip: null }],
];

const boundaries = (): Op[] =>
  FLIPS.map(([options, cell]): Op => ["policy", argv(options), {}, { ...BASE, ...cell }]);

const nameArb = pick("repo-a", "repo-b", "old-a", "Repo-A", " repo-a ", "repo-z", "", "x/y", "é");
const cellArb: fc.Arbitrary<Op> = fc
  .record({
    options: fc.record({
      now: pick(NOW, "2026-12-21T10:00:00+02:00"),
      repoName: mostly<string | undefined>(undefined, "repo-a", "repo-z", "old-a", "bad/name", ""),
      base: fc.boolean(),
      plan: fc.boolean(),
      source: pick<readonly string[]>([], [], FORGE, GITHUB, [
        "--adapter",
        "./adapter",
        "--target",
        STATE.target,
      ]),
      operation: pick(undefined, undefined, "merge", "queue"),
      attestation: pick(undefined, "att.json", "label.json"),
    }),
    view: fc.record(
      {
        followups: mostly<Json>(
          [],
          [{ kind: "preferred-review", needs: "x" }],
          [{ kind: "resume", needs: "!x" }],
          "x",
        ),
        preferences: fc.record(
          {
            ledger: pick(
              { repo_aliases: { "old-a": "repo-a" } },
              { repo_aliases: { "repo-z": "repo-a", "repo-a": "repo-z" } },
              { repo_aliases: { ".": "repo-a" } },
            ),
            review: fc.record(
              {
                cross_family_high_risk: pick<Json>(true, false, "strict", null, "bogus"),
                signal: mostly("none", "label:approved"),
              },
              { requiredKeys: [] },
            ),
            landing: pick(
              { merge_queue: "auto" },
              { merge_queue: "off" },
              { merge_queue: "required" },
              { merge_queue: null },
            ),
          },
          { requiredKeys: [] },
        ),
      },
      { requiredKeys: [] },
    ),
    raw: mostly<JsonObject>(
      {},
      SCOPED,
      legacy(null),
      legacy({ [OWNED]: ROW }),
      legacy({ [OWNED]: { ...ROW, repo: "repo-q" }, [OTHER]: ROW }),
    ),
    owned: fc.boolean(),
    parsed: mostly<JsonObject>(
      {},
      STATUS,
      { "Merge-queue": "on" },
      { "Review-options": { cross_family_high_risk: true } },
      { "Review-signal": "label:approved" },
    ),
    invalid: fc.boolean(),
    identity: nameArb.map((name): JsonObject => (name === "x/y" ? {} : { "Repo-name": name })),
    admission: pick(null, null, null, "", "resolve the alias switch"),
    bundle: pick<Bundle>(
      null,
      null,
      { resolved: "repo-b", conflict: false },
      { resolved: null, conflict: true },
    ),
    project: pick<JsonObject | "<error>">({ "Repo-name": "repo-p" }, {}, "<error>"),
    worktree: pick<readonly [number, string]>([0, "true\n"], [0, "false\n"], [128, ""]),
    log_repo: pick(null, "repo-l", "", "repo-a"),
    checkout: pick<readonly [readonly string[], readonly string[]]>(
      [[], []],
      [["repo-a"], []],
      [["repo-c", "old-a"], ["repo-i"]],
    ),
    rows: mostly<readonly string[] | string>(
      [],
      ["repo-r"],
      "<oserror>",
      "<valueerror>",
      "<unicodeerror>",
    ),
    risk: mostly<boolean | string>(false, true, "a changed path is not valid UTF-8"),
    cross: pick<Json>(false, true, "strict", null),
    scoped: pick<Json>(null, null, "strict", false),
    infer: pick<Cell["infer"]>(null, [sha("c"), sha("a")], [null, null]),
    detection: pick(true, false, null),
    read: pick<ForgeRange | null>(STATE, STATE, null),
    observed: pick<Record<string, Json>>({}, {}, { _observed_landing: true }),
  })
  .map((c): Op => {
    const raw = c.raw;
    const refs = (raw["preferences"] as { review?: { legacy_item_refs?: Json } } | undefined)
      ?.review?.legacy_item_refs;
    const keys =
      typeof refs === "object" && refs !== null && !Array.isArray(refs) ? Object.keys(refs) : [];
    const cell: Cell = {
      ...BASE,
      raw,
      view: c.view,
      parsed: c.parsed,
      invalid: c.invalid,
      identity: c.identity,
      admission: c.admission,
      bundle: c.bundle,
      project: c.project,
      worktree: c.worktree,
      log_repo: c.log_repo,
      checkout: c.checkout,
      rows: c.rows,
      risk: c.risk,
      infer: c.infer,
      tip: c.infer === null ? null : sha("e"),
      detection: c.detection,
      read: c.read,
      a: c.observed,
      owners: c.owned ? keys : null,
      options: { cross_family_high_risk: c.cross, scoped_cross_family_requirement: c.scoped },
    };
    return ["policy", argv(c.options), {}, cell];
  });

const nameText = fc.oneof(
  pick("repo", " repo ", "a/b/", "a\\b", "/..", "", ".", "..", "a/..", "//x", "x.git", "é", "a b"),
  fc.string({ unit: pick("a", "/", "\\", ".", " ", "-", "_", "#", "1", "é"), maxLength: 8 }),
  pick("github.com/O/R.git#1", "host:0443/g/r.git#x", "host:8443/g/r#7", "GitHub.com/o/r#1"),
);
const aliasMap = fc.dictionary(
  pick("a", "b", "c", " ", "x/a", "A", "."),
  pick<Json>("a", "b", "c", "x/b", ".", "..", "unknown", "/", 5),
  { maxKeys: 4 },
);

const unusual = (text: string) =>
  Array.from(text).some((char) => (char.codePointAt(0) ?? 0) > 0x7f);

void test("the landing policy matches the Python oracle on a fresh corpus", () => {
  const ops: Op[] = [
    ...boundaries(),
    ...fc.sample(cellArb, { numRuns: 2500, seed: 617_58 }),
    ...fc
      .sample(fc.tuple(nameText, aliasMap), { numRuns: 500, seed: 617_59 })
      .map(([text, aliases]): Op => ["names", text, aliases]),
  ].map((op) => JSON.parse(JSON.stringify(op)) as Op);
  const expected = python(ops);
  let deferred = 0;
  for (const [index, op] of ops.entries()) {
    const want = expected[index];
    const actual = local(op, want);
    if (canon(actual) === '["defer"]') {
      deferred++;
      assert.ok(unusual(JSON.stringify(op)), JSON.stringify(op));
      continue;
    }
    const crash = Array.isArray(want) && want[0] === "crash";
    assert.equal(canon(actual), canon(crash ? ["crash"] : want), JSON.stringify(op));
  }
  assert.ok(deferred < ops.length * 0.1, `${deferred} of ${ops.length} deferred`);
  const oracle = JSON.stringify(expected);
  assert.ok(!oracle.includes('["crash",'), "the oracle crashed");
  const refused = oracle.split('"argv-error"').length - 1;
  assert.ok(refused < ops.length * 0.05, `${refused} of ${ops.length} argv refused`);
  for (const marker of [
    '["stop",0,',
    '["policy",',
    '{"association":',
    '"_from":"defaults"',
    '"raw":true',
    '"required":true',
    '"queue":true',
  ])
    assert.ok(oracle.includes(marker), marker);
  for (const text of [
    "put preferences.review.legacy_item_refs in base assets.yaml",
    "repair preferences.review.signal",
    "pass a canonical repository name or alias with --repo-name",
    "action: resolve the alias switch",
    "pass a git checkout with --repo-dir",
    "restore access to the review ledger",
    "ask the owner to decide whether to map repo-z to repo-a in preferences.ledger.repo_aliases",
    "repair preferences.review.legacy_item_refs in assets.yaml",
    "use the ledger repository in the owner's legacy item association",
    "repair preferences.review.cross_family_high_risk in assets.yaml",
    "hold landing; pass the current --base and --head to classify changed paths",
    "set preferences.landing.merge_queue to auto, off or required",
    "verify GitHub queue availability before landing",
    "gh api --hostname github.com",
  ])
    assert.ok(oracle.includes(JSON.stringify(text).slice(1, -1)), text);
});
