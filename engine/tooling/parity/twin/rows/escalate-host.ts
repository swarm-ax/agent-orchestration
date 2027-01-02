// `escalate` on a host without an assets file, and the review cap advisories it prints (#3623).
// Left out, because Python and main already differ there: the command of a round recorded under a
// flattened URL (#2104), and an assets folder, which main refuses on the other stream.
import {
  ASSETS,
  build,
  CONFIG,
  local,
  PULL,
  pull,
  rounds,
  row,
  spent,
  type Fields,
  type Spec,
} from "./escalate-fixture.ts";

const URL_PULL = "https://github.com/example/fixture/pull/41";
const urlPull: Fields = {
  ref: "https:-github.com-example-fixture-pull-41",
  ref_identity: {
    ...(pull["ref_identity"] as Fields),
    proof: { fetch: "github.com/example/fixture", route: "pull" },
  },
};
const meadow: Fields = {
  repo: "meadow",
  ref: "github.com-acme-meadow#41",
  ref_identity: {
    ...(pull["ref_identity"] as Fields),
    repo_path: "acme/meadow",
    proof: { fetch: "github.com/acme/meadow" },
  },
};
const meadowLabel: Fields = {
  repo: "meadow",
  ref: "pr-41",
  ref_identity: {
    version: 1,
    kind: "local",
    namespace: "meadow",
    local_id: "pr-41",
    external: "unverified",
  },
};
const round = (fields: Fields, run = "1"): string =>
  row({
    event: "review-round",
    run_id: `review-${run}`,
    result: "findings",
    implementer: "gpt-6-2-sol",
    reviewer: "claude-opus-5-5",
    finding_classes: { "regression-vs-base": 2 },
    ...fields,
  });
const cooling = row({
  event: "capacity",
  provider: "claude",
  model: "claude-opus-5-5",
  step: 0,
  until: "2099-01-01T00:00:00+00:00",
});

const defers = (reason: string) => ({ expected: { exit: 1, reason } }) as const;
const OTHER_ROWS = defers("other rows name the pull request");

const noAssets = { [`${CONFIG}/assets.yaml`]: undefined };
const noLedger = { [`${CONFIG}/ledger.jsonl`]: undefined };
const catalog = (text: string) => ({ [`${CONFIG}/catalog.local.yaml`]: text });
const LOCAL_MODEL = `models:
  - id: zed-1
    name: Zed
    family: zed
    context_window: 100000
    cost: normal
    rating: rated
    scores: {low: 40, medium: 52, high: 54}
    confidence: high
    source: x
    notes: x
`;
const HOSTS: Readonly<Record<string, NonNullable<Spec["files"]>>> = {
  "no assets": noAssets,
  "no assets beside a local catalog": { ...noAssets, ...catalog("models: []\n") },
  "no assets beside a plan": {
    ...noAssets,
    [`${CONFIG}/plans/garden.md`]: "# Garden\n\n## Items\n\n| Item | State |\n|---|---|\n",
  },
};
const hosts = Object.entries(HOSTS).flatMap(([host, files]): Spec[] => [
  { name: `${host}: no history`, files },
  { name: `${host}: no ledger`, files: { ...files, ...noLedger } },
  { name: `${host}: orchestrator`, files, orchestrator: true },
  { name: `${host}: escalations spent`, files, ledger: spent(local("item-70")) },
  { name: `${host}: review cap`, files, ledger: rounds(local("item-70")) },
  { name: `${host}: cooldown`, files, ledger: cooling },
  { name: `${host}: pull request`, files, ref: PULL },
  { name: `${host}: pull request URL`, files, ref: URL_PULL },
  { name: `${host}: number beside the pull request`, files, ref: "#41", ledger: round(pull) },
  { name: `${host}: refused input`, files, extra: ["--current", "codex:unknown@low"] },
  {
    name: `${host}: approved emergency effort`,
    files,
    extra: ["--approved", "--to", "codex:gpt-6-2-sol@max"],
  },
  {
    name: `${host}: another repository's pull request`,
    files,
    ref: "https://github.com/acme/meadow/pull/41",
    ...defers("no remote proves the ref"),
  },
  {
    name: `${host}: a ref past 64 characters`,
    files,
    ref: `fix/x${"-".repeat(60)}`,
    ...defers("escalation ref or checkout"),
  },
]);
const inputs: Spec[] = [
  {
    name: "no assets: a model only the local catalog names",
    files: { ...noAssets, ...catalog(LOCAL_MODEL) },
    extra: ["--current", "codex:zed-1@low", "--available", "codex:zed-1"],
  },
  { name: "an assets path that names no file", extra: ["--assets", "{work}/none.yaml"] },
  { name: "a ledger in folders that do not exist", extra: ["--ledger", "{work}/new/a/l.jsonl"] },
  {
    name: "a ledger in folders that do not exist, no assets",
    files: noAssets,
    extra: ["--ledger", "{work}/new/a/l.jsonl"],
  },
];

const REFS = { number: "#41", "bare number": "41", "forge ref": PULL, URL: URL_PULL };
const HISTORIES: Readonly<Record<string, string>> = {
  "a round of the pull request": round(pull),
  "a round of its URL": round(urlPull),
  "rounds of both spellings": round(urlPull) + round(pull, "2"),
  "another repository's round": round(meadow),
  "another repository's label": round(meadowLabel),
  "its round and another repository's": round(pull) + round(meadow, "2"),
  "a cap decision": round({ ...pull, cap_decision: "land" }),
  "its review cap": rounds(pull),
  "its escalations spent": round(pull) + spent(pull),
};
/** main answers these three like Python or leaves them to it, and so must this. */
const ELSEWHERE = new Set(["forge ref: a round of its URL"]);
/** The histories another reader of Python judges, for each ref. Main left them to it too. */
const LEFT: Readonly<Record<string, ReturnType<typeof defers>>> = {
  "number: another repository's label": OTHER_ROWS,
  "number: its round and another repository's": OTHER_ROWS,
  "bare number: another repository's label": OTHER_ROWS,
  "bare number: its round and another repository's": OTHER_ROWS,
  "forge ref: rounds of both spellings": defers("two spellings of the ref"),
  "URL: another repository's round": OTHER_ROWS,
  "URL: another repository's label": OTHER_ROWS,
  "URL: its round and another repository's": OTHER_ROWS,
  "URL: a cap decision": OTHER_ROWS,
};
const advised = Object.entries(REFS).flatMap(([name, ref]) =>
  Object.entries(HISTORIES).flatMap(([history, ledger]): Spec[] =>
    ELSEWHERE.has(`${name}: ${history}`)
      ? []
      : [
          { name: `${name}: ${history}`, ref, ledger, ...LEFT[`${name}: ${history}`] },
          {
            name: `${name}: ${history}, orchestrator`,
            ref,
            ledger,
            orchestrator: true,
            ...LEFT[`${name}: ${history}`],
          },
        ],
  ),
);

const ASSETS_FLAG = ["--assets", "{config}/assets.yaml"];
const commands = (
  [
    ["label", "item-70", rounds(local("item-70"))],
    ["forge ref", PULL, rounds(pull)],
    ["URL", URL_PULL, rounds(urlPull)],
    ["spent forge ref", PULL, spent(pull)],
  ] as const
).flatMap(([name, ref, ledger]): Spec[] =>
  [false, true].map((orchestrator) => ({
    name: `${name}${orchestrator ? ", orchestrator" : ""}: the command repeats --assets`,
    ref,
    ledger,
    extra: ASSETS_FLAG,
    ...(orchestrator ? { orchestrator: true as const } : {}),
  })),
);

/** A label such as `pr-41`, which no remote proves: `n` is a round of its own without an identity,
 * `i` one that recorded the label's, `f` another repository's, and `c` a cap decision. */
const LABEL = { version: 1, kind: "local", local_id: "pr-41", external: "unverified" };
const LABEL_ROUNDS: Readonly<Record<string, Fields>> = {
  n: { ref: "pr-41" },
  i: { ref: "pr-41", ref_identity: { ...LABEL, namespace: "fixture" } },
  f: { ref: "pr-41", repo: "meadow" },
  c: { ref: "pr-41", event: "review-cap", decision: "land" },
};
const labelRounds = (history: string): string =>
  Array.from(history, (kind, at) => round(LABEL_ROUNDS[kind] ?? {}, String(at))).join("");
const ROLES = {
  implementer: {},
  reviewer: { reviewer: true },
  orchestrator: { orchestrator: true },
} as const;
const labels = [
  "n",
  "i",
  "f",
  "nnn",
  "iii",
  "inn",
  "nii",
  "nf",
  "fn",
  "fnnn",
  "innnf",
  "c",
  "nnnc",
].flatMap((history) =>
  Object.entries(ROLES).map(([role, who]): Spec => ({
    name: `label, ${role}: rounds ${history}`,
    ref: "pr-41",
    ledger: labelRounds(history),
    ...who,
    ...(history.includes("c") ? OTHER_ROWS : {}),
  })),
);
/** Rounds whose ref only resembles the label: Python reads an own one that holds the number. */
const near = ["pr-41-fix", "41-fix", "pr-410", "#41", "41"].flatMap((ref) =>
  [{}, { repo: "meadow" }].flatMap((repo) =>
    ["", "n"].map((after): Spec => ({
      name: `label after ${"repo" in repo ? "another repository's" : "an own"} ${ref} ${after}`,
      ref: "pr-41",
      ledger: round({ ref, ...repo }, "near") + labelRounds(after),
      ...("repo" in repo || ref === "pr-410" ? {} : OTHER_ROWS),
    })),
  ),
);
/** Other spellings of the same number, with the defer each one gets without rows and with them. */
const FORM = defers("escalation ref or checkout");
const ODD = defers("a ref Python reads another way");
const OWN_NUMBER = defers("an unverified number's own rounds print an advisory");
const SPELLINGS = {
  "PR-41": [{}, OTHER_ROWS],
  pr_41: [FORM, FORM],
  "pr#41": [FORM, FORM],
  "pr 41": [{}, OWN_NUMBER],
  "PR 41": [{}, OTHER_ROWS],
  " #41 ": [FORM, FORM],
  "#041": [ODD, ODD],
  pr41: [ODD, ODD],
} as const;
const spellings = Object.entries(SPELLINGS).flatMap(([ref, [alone, rows]]): Spec[] => [
  { name: `spelled "${ref}": no history`, ref, ...alone },
  { name: `spelled "${ref}": its label's round`, ref, ledger: labelRounds("n"), ...rows },
  { name: `spelled "${ref}": its label's cap`, ref, ledger: labelRounds("nnn"), ...rows },
  {
    name: `spelled "${ref}": a round of the pull request`,
    ref,
    ledger: round(pull),
    ...(rows === OWN_NUMBER ? OTHER_ROWS : rows),
  },
]);

/** An assets path or a ledger that is no plain file. */
const ASSETS_AT = `${CONFIG}/assets.yaml`;
const shapes: Spec[] = [
  { name: "an empty assets file", files: { [ASSETS_AT]: "" } },
  { name: "an assets file of comments", files: { [ASSETS_AT]: "# none\n" } },
  {
    name: "a dangling assets link",
    files: noAssets,
    links: { [ASSETS_AT]: "gone.yaml" },
    ...defers("dangling input"),
  },
  {
    name: "a linked assets file",
    files: { ...noAssets, "home/real.yaml": ASSETS },
    links: { [ASSETS_AT]: "../../real.yaml" },
  },
  {
    name: "a dangling ledger link, no assets",
    files: { ...noAssets, ...noLedger },
    links: { [`${CONFIG}/ledger.jsonl`]: "gone.jsonl" },
    ...defers("unsupported ledger layout"),
  },
  {
    name: "a ledger folder, no assets",
    files: { ...noAssets, ...noLedger, [`${CONFIG}/ledger.jsonl/x`]: "x\n" },
  },
  {
    name: "a ledger below a file, no assets",
    files: { ...noAssets, "work/plain": "x\n" },
    extra: ["--ledger", "plain/l.jsonl"],
    ...defers("ledger parent is not a directory"),
  },
  { name: "an empty local catalog, no assets", files: { ...noAssets, ...catalog("") } },
  {
    name: "a broken local catalog, no assets",
    files: { ...noAssets, ...catalog("models: [\n") },
    ...defers("reviewer selection: the local models are not a list"),
  },
];

/** The same hosts under the other ways to say where the call runs. */
const away: Record<string, string> = {
  "home/other/.git/HEAD": "ref: refs/heads/main\n",
  "home/other/.git/config": `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = https://github.com/example/fixture.git\n`,
  "home/other/.git/objects/info/packs": "",
  "home/other/.git/refs/heads/topic": "",
  "home/loose/note.txt": "x\n",
  "work/docs/guide.md": "x\n",
};
const PLACES: Readonly<Record<string, Pick<Spec, "repo" | "cwd" | "git" | "home" | "extra">>> = {
  "own folder": { repo: ["--repo", "."] },
  "another checkout": { repo: ["--repo", "~/other"] },
  "a loose folder": { repo: ["--repo", "~/loose", "--repo-name", "fixture"] },
  "a name": { repo: ["--repo", "fixture"] },
  "a subfolder": { cwd: "docs" },
  "outside Git": { git: false, repo: ["--repo-name", "fixture"] },
  "HOME unset": { home: null, extra: ["--assets", "{config}/assets.yaml"] },
  "HOME empty": { home: "", extra: ["--assets", "{config}/assets.yaml"] },
};
const places = Object.entries(PLACES).flatMap(([place, where]): Spec[] => {
  const bare = { ...where, files: { ...away, ...noAssets } };
  const full = { ...where, files: away };
  return [
    { ...bare, name: `${place}, no assets: no history` },
    { ...bare, name: `${place}, no assets: review cap`, ledger: rounds(local("item-70")) },
    { ...bare, name: `${place}, no assets: spent`, ledger: spent(local("item-70")) },
    { ...bare, name: `${place}, no assets: reviewer`, reviewer: true },
    { ...bare, name: `${place}, no assets: findings`, cause: "findings", reviewer: true },
    { ...bare, name: `${place}, no assets: full`, extra: [...(where.extra ?? []), "--full"] },
    {
      ...full,
      name: `${place}: number, round of the pull request`,
      ref: "#41",
      ledger: round(pull),
    },
    {
      ...full,
      name: `${place}: URL, review cap of the pull request`,
      ref: URL_PULL,
      ledger: rounds(pull),
      // Neither folder has the remote that proves the pull request.
      ...(place === "a loose folder" || where.git === false
        ? defers("no remote proves the ref")
        : {}),
    },
    { ...full, name: `${place}: label at its cap`, ref: "pr-41", ledger: labelRounds("nnn") },
  ];
});

export const cases = [
  ...hosts,
  ...inputs,
  ...advised,
  ...commands,
  ...labels,
  ...near,
  ...spellings,
  ...shapes,
  ...places,
].map(build);
