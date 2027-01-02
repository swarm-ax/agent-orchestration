// `escalate --repo`: argparse reads it as `--repo-name`, but a value that names a directory is the
// checkout (#3623). Every form answers like Python; the one that reads another user's home defers.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  ASSETS,
  build,
  local,
  PULL,
  pull,
  rounds,
  row,
  spent,
  type Fields,
  type Spec,
} from "./escalate-fixture.ts";

const checkout = (at: string, origin: string): Record<string, string> => ({
  [`${at}/.git/HEAD`]: "ref: refs/heads/main\n",
  [`${at}/.git/config`]: `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = https://github.com/example/${origin}.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`,
  [`${at}/.git/objects/info/packs`]: "",
  [`${at}/.git/refs/heads/topic`]: "",
});
/** The folders a form can name. None of them is at the root of a real repository but `work`. */
const FOLDERS = {
  "work/docs/guide.md": "x\n",
  "work/plain": "x\n",
  "home/loose/note.txt": "x\n",
  "home/fixture/note.txt": "x\n",
};

/** The rows of another repository's label, which main leaves to Python with or without `--repo`. */
const OTHER_ROWS = {
  expected: { exit: 1, reason: "other rows name the pull request" },
} satisfies Partial<Spec>;
const UNPROVEN = {
  expected: { exit: 1, reason: "no remote proves the ref" },
} satisfies Partial<Spec>;
const THEIRS = {
  expected: { exit: 1, reason: "--repo in another user's home" },
} satisfies Partial<Spec>;
const URL_PULL = "https://github.com/example/fixture/pull/41";

/** Spellings of the working directory's own checkout. */
const OWN: Readonly<Record<string, readonly string[]>> = {
  dot: ["--repo", "."],
  "dot slash": ["--repo", "./"],
  "dot attached": ["--repo=."],
  absolute: ["--repo", "{work}"],
  "absolute attached": ["--repo={work}"],
  "below the home": ["--repo", "~/../work"],
  subfolder: ["--repo", "docs"],
  "before its name": ["--repo", ".", "--repo-name", "fixture"],
  "after its name": ["--repo-name", "fixture", "--repo", "."],
  "before another name": ["--repo", ".", "--repo-name", "meadow"],
  "then a name": ["--repo", ".", "--repo", "fixture"],
  twice: ["--repo", "./", "--repo", "."],
  "after the same text as a name": ["--repo-name", ".", "--repo", "."],
  "after an abbreviated name": ["--rep", "meadow", "--repo", "."],
};
const own = Object.entries(OWN).flatMap(([name, repo]): Spec[] => {
  const pinned = name === "before another name" ? OTHER_ROWS : {};
  return [
    { name: `own ${name}: no history`, repo },
    { name: `own ${name}: label at its cap`, repo, ledger: rounds(local("item-70")), ...pinned },
    {
      name: `own ${name}: pr-41 at its cap`,
      repo,
      ref: "pr-41",
      ledger: rounds({ ref: "pr-41" }),
      // Python prints an advisory first that the engine does not write (#618).
      expected: { exit: 1, reason: "escalation review hold" },
    },
    { name: `own ${name}: escalations spent`, repo, ledger: spent(local("item-70")), ...pinned },
  ];
});
const ownRefs = (["dot", "absolute", "subfolder"] as const).flatMap((name): Spec[] => {
  const repo = OWN[name] ?? [];
  return [
    { name: `own ${name}: number`, repo, ref: "#41" },
    { name: `own ${name}: number at its cap`, repo, ref: "#41", ledger: rounds(pull) },
    {
      name: `own ${name}: number at its cap, orchestrator`,
      repo,
      ref: "#41",
      ledger: rounds(pull),
      orchestrator: true,
    },
    { name: `own ${name}: pull request`, repo, ref: PULL },
    { name: `own ${name}: pull request at its cap`, repo, ref: PULL, ledger: rounds(pull) },
    {
      name: `own ${name}: pull request URL at its cap`,
      repo,
      ref: URL_PULL,
      ledger: rounds({
        ...pull,
        ref: "https:-github.com-example-fixture-pull-41",
        ref_identity: {
          ...(pull["ref_identity"] as Fields),
          proof: { fetch: "github.com/example/fixture", route: "pull" },
        },
      }),
    },
    { name: `own ${name}: orchestrator`, repo, orchestrator: true },
    {
      name: `own ${name}: orchestrator at the cap`,
      repo,
      orchestrator: true,
      ledger: rounds(local("item-70")),
    },
    { name: `own ${name}: full`, repo, extra: ["--full"] },
    {
      name: `own ${name}: refused input`,
      repo,
      extra: ["--current", "codex:unknown@low"],
    },
    {
      name: `own ${name}: policy of the root`,
      repo,
      ledger: rounds(local("item-70", "barn")).replaceAll('"fixture"', '"barn"'),
      files: {
        "work/.agents/orchestration.md": '- Repo-name: barn\n- Review-options: {"max_rounds": 2}\n',
      },
    },
    {
      name: `own ${name}: outside Git`,
      repo,
      git: false,
      ledger: rounds({
        ...local("item-70", name === "subfolder" ? "docs" : "work"),
        repo: name === "subfolder" ? "docs" : "work",
      }),
    },
    {
      name: `own ${name}: outside Git, another repository's rows`,
      repo,
      git: false,
      ledger: rounds({ ...local("item-70", "meadow"), repo: "meadow" }),
      ...OTHER_ROWS,
    },
  ];
});

/** Folders that are not the working directory's checkout. */
const ELSEWHERE: Readonly<Record<string, readonly string[]>> = {
  "a loose folder": ["--repo", "../home/loose"],
  "a loose folder, absolute": ["--repo", "{home}/loose"],
  "a loose folder named as the repository": ["--repo", "~/fixture"],
  "a loose folder and a name": ["--repo", "~/loose", "--repo-name", "fixture"],
  "another checkout": ["--repo", "~/other"],
  "another checkout of the repository": ["--repo", "~/copy"],
};
const elsewhere = Object.entries(ELSEWHERE).flatMap(([name, repo]): Spec[] => {
  const files = {
    ...checkout("home/other", "meadow"),
    "home/other/.agents/orchestration.md": '- Review-options: {"max_rounds": 5}\n',
    ...checkout("home/copy", "fixture"),
  };
  // The rows are the fixture's, and no remote of a folder without one proves its pull request.
  const same = name.includes("of the repository") || repo.some((word) => word.endsWith("fixture"));
  const labels = same ? {} : OTHER_ROWS;
  const pulls = name.includes("of the repository") ? {} : UNPROVEN;
  return [
    { name: `${name}: no history`, repo, files },
    { name: `${name}: label at its cap`, repo, files, ledger: rounds(local("item-70")), ...labels },
    { name: `${name}: number`, repo, files, ref: "#41" },
    { name: `${name}: pull request`, repo, files, ref: PULL },
    { name: `${name}: pull request, full`, repo, files, ref: PULL, extra: ["--full"] },
    {
      name: `${name}: pull request at its cap`,
      repo,
      files,
      ref: PULL,
      ledger: rounds(pull),
      ...pulls,
    },
    {
      name: `${name}: pull request beside another item`,
      repo,
      files,
      ref: PULL,
      ledger: rounds(local("item-412")),
    },
    { name: `${name}: pull request URL`, repo, files, ref: URL_PULL },
    {
      name: `${name}: escalations spent`,
      repo,
      files,
      ledger: spent(local("item-70")),
      ...labels,
    },
    { name: `${name}: orchestrator`, repo, files, orchestrator: true },
  ];
});

/** Values that name no directory, which are the repository's name. */
const NAMES: Readonly<Record<string, readonly string[]>> = {
  "a name": ["--repo", "fixture"],
  "a name, attached": ["--repo=fixture"],
  "another name": ["--repo", "meadow"],
  "an owner and name": ["--repo", "example/fixture"],
  "a file": ["--repo", "plain"],
  "below a file": ["--repo", "plain/.."],
  "a missing path": ["--repo", "./gone"],
  empty: ["--repo", ""],
  "too long for a path": ["--repo", "m".repeat(300)],
  "the home of no user": ["--repo", "~nobody-here"],
  "the home of no user, attached": ["--repo=~nobody-here"],
  "below the home of no user": ["--repo", "~nobody-here/fixture"],
  "below the home of no user, attached": ["--repo=~nobody-here/fixture"],
  "a user id": ["--repo", "~0/fixture"],
  "a user with shell characters": ["--repo", "~a b$(id)/fixture"],
  "missing below the home of a user": ["--repo", "~root/gone/fixture"],
  "missing below the home": ["--repo", "~/gone"],
  "--repo-name with a directory": ["--repo-name", "."],
  "--repo-name with a name": ["--repo-name", "fixture"],
  "an abbreviated --repo-name with a directory": ["--rep", "."],
  "no option": [],
};
/** The names of `NAMES` that are the fixture's own. */
const OWN_NAMES = new Set([
  "a name",
  "a name, attached",
  "an owner and name",
  "empty",
  "below the home of no user",
  "below the home of no user, attached",
  "a user id",
  "a user with shell characters",
  "missing below the home of a user",
  "--repo-name with a name",
  "no option",
]);
const names = Object.entries(NAMES).flatMap(([name, repo]): Spec[] => [
  { name: `${name}: no history`, repo },
  { name: `${name}: number`, repo, ref: "#41" },
  {
    name: `${name}: label at its cap`,
    repo,
    ledger: rounds(local("item-70")),
    ...(OWN_NAMES.has(name) ? {} : OTHER_ROWS),
  },
]);

const deferred = (["--repo ~root", "--repo=~root", "--repo ~root/"] as const).map((form): Spec => ({
  name: `${form}: the home of another user`,
  repo: form.includes("=") ? [form] : form.split(" "),
  ...THEIRS,
}));

/** The checkouts and links the remaining forms name, beside the working directory's own. */
const PLACES: Readonly<Record<string, string>> = {
  ...checkout("home/other", "meadow"),
  ...checkout("home/my repo", "fixture"),
  "home/my repo/docs/guide.md": "x\n",
  "home/bare/HEAD": "ref: refs/heads/main\n",
  "home/bare/config": `[core]\n\trepositoryformatversion = 0\n\tbare = true\n[remote "origin"]\n\turl = https://github.com/example/fixture.git\n`,
  "home/bare/objects/info/packs": "",
  "home/bare/refs/heads/topic": "",
  "home/linked/.git": "gitdir: {work}/.git/worktrees/linked\n",
  "work/.git/worktrees/linked/HEAD": "ref: refs/heads/main\n",
  "work/.git/worktrees/linked/commondir": "../..\n",
  "work/.git/worktrees/linked/gitdir": "{home}/linked/.git\n",
};
const LINKS: Readonly<Record<string, string>> = {
  "home/to-work": "{work}",
  "home/to-copy": "my repo",
  "home/to-folder": "my repo/docs",
  "home/to-loose": "loose",
  "home/to-bare": "bare",
  "home/to-file": "loose/note.txt",
  "home/to-nothing": "gone",
};
type Pin = Partial<Spec>;
/** A form, with the defer it gets at the cap of the label and of the pull request, or always, and
 * whether only its calls at the cap are asked. */
type Form = Pick<Spec, "repo" | "cwd" | "home"> & {
  label?: Pin;
  pulls?: Pin;
  always?: Pin;
  capped?: true;
};
/** The fixture's rows are another repository's here, and no remote proves its pull request. */
const LOOSE = { label: OTHER_ROWS, pulls: UNPROVEN };
/** With an empty HOME the home is `/`, which has no name: Python records nothing there, and only its
 * dry run without rows answers, as main's did by chance. The process suite checks that one defers. */
const NAMELESS = {
  expected: { exit: 1, reason: "selection requires a repository identity" },
} satisfies Pin;
const ROOT = { label: NAMELESS, pulls: NAMELESS, capped: true } as const;
/** The value is the repository's name, in the working directory's own checkout. */
const NAMED = { label: OTHER_ROWS, pulls: OTHER_ROWS };
const FORMS: Readonly<Record<string, Form>> = {
  "the home": { repo: ["--repo", "~"], ...LOOSE },
  "the home, trailing slash": { repo: ["--repo", "~/"], ...LOOSE },
  "the home, attached": { repo: ["--repo=~"], ...LOOSE },
  "the home, HOME unset": { repo: ["--repo", "~"], home: null, ...LOOSE },
  "the home, trailing slash, HOME unset": { repo: ["--repo", "~/"], home: null, ...LOOSE },
  "the home, HOME empty": { repo: ["--repo", "~"], home: "", ...ROOT },
  "the home, trailing slash, HOME empty": { repo: ["--repo", "~/"], home: "", ...ROOT },
  "own folder, HOME unset": { repo: ["--repo", "."], home: null },
  "own folder, HOME empty": { repo: ["--repo", "."], home: "" },
  "a user without a home": { repo: ["--repo", "~nobody"], ...NAMED },
  "below a user without a home": { repo: ["--repo", "~nobody/fixture"] },
  "a link to the own checkout": { repo: ["--repo", "~/to-work"] },
  "a link to a checkout": { repo: ["--repo", "~/to-copy"] },
  "a link to a checkout, trailing slash": { repo: ["--repo", "~/to-copy/"] },
  "a link to a folder of a checkout": { repo: ["--repo", "~/to-folder"] },
  "a link to a loose folder": { repo: ["--repo", "~/to-loose"], ...LOOSE },
  "a link to a bare repository": { repo: ["--repo", "~/to-bare"] },
  "a link to a file": { repo: ["--repo", "~/to-file"], ...NAMED },
  "a broken link": { repo: ["--repo", "~/to-nothing"], ...NAMED },
  "a bare repository": { repo: ["--repo", "~/bare"] },
  "a bare repository and a name": { repo: ["--repo", "~/bare", "--repo-name", "fixture"] },
  "a linked worktree": { repo: ["--repo", "~/linked"] },
  "a subfolder, trailing slash": { repo: ["--repo", "docs/"] },
  "another checkout, trailing slash": { repo: ["--repo", "../home/other/"], ...LOOSE },
  "absolute, trailing slash": { repo: ["--repo", "{work}/"] },
  "a name with spaces": { repo: ["--repo", "../home/my repo"] },
  "a folder below a name with spaces": { repo: ["--repo", "~/my repo/docs"] },
  "the parent, from a subfolder": { repo: ["--repo", ".."], cwd: "docs" },
  "itself, from a subfolder": { repo: ["--repo", "."], cwd: "docs" },
  "no option, from a subfolder": { repo: [], cwd: "docs" },
  "two checkouts": { repo: ["--repo", ".", "--repo", "~/other"], ...LOOSE },
  "two checkouts, own last": { repo: ["--repo", "~/other", "--repo", "."] },
  "a name, then a directory": { repo: ["--repo", "meadow", "--repo", "."], ...NAMED },
  "another user's home, then a directory": { repo: ["--repo", "~root", "--repo", "."] },
  "a directory, then another user's home": {
    repo: ["--repo", ".", "--repo", "~root"],
    always: THEIRS,
  },
  "empty, attached": { repo: ["--repo="] },
  "a directory, then empty": { repo: ["--repo", "~/other", "--repo", ""], ...LOOSE },
};
const forms = Object.entries(FORMS).flatMap(
  ([name, { label, pulls, always, capped, ...form }]): Spec[] => {
    // Without the fixture's HOME, the default assets file would be the one of the user's own home.
    const extra = form.home === undefined ? [] : ["--assets", "{config}/assets.yaml"];
    const call = { ...form, extra, ...always };
    const open: Spec[] = [
      { ...call, name: `${name}: no history` },
      { ...call, name: `${name}: number`, ref: "#41" },
    ];
    return [
      ...(capped === true ? [] : open),
      { ...call, name: `${name}: label at its cap`, ledger: rounds(local("item-70")), ...label },
      {
        ...call,
        name: `${name}: pull request at its cap`,
        ref: PULL,
        ledger: rounds(pull),
        ...pulls,
      },
    ];
  },
);

/** The places every item and option form below is asked about. */
const ASKED: Readonly<Record<string, readonly string[]>> = {
  "no option": [],
  "own folder": ["--repo", "."],
  "a name with spaces": ["--repo", "~/my repo"],
  "another checkout": ["--repo", "~/other"],
};
const ISSUE = "https://github.com/example/fixture/issues/41";
/** The engine reads no catalog but the skill's own, and main's copy of the skill is elsewhere. */
const CATALOG = resolve(
  import.meta.dirname,
  "../../../../../skills/agent-orchestration/catalog.yaml",
);
const OWN_FILES = {
  "work/own/assets.yaml": ASSETS,
  "work/own/catalog.yaml": readFileSync(CATALOG, "utf8"),
};
const decided = rounds(local("item-70")).concat(
  row({
    event: "review-cap",
    decision: "close-and-redesign",
    run_id: "review-3",
    reason: "the same class came back",
    ...local("item-70"),
  }),
);
const items = Object.entries(ASKED).flatMap(([name, repo]): Spec[] => {
  // The rows at the cap are the fixture's, so another repository's checkout leaves them to Python.
  const other = name === "another checkout";
  const pinned = other ? OTHER_ROWS : {};
  const capped = { ...pinned, repo, ledger: rounds(local("item-70")), files: OWN_FILES };
  const beside = {
    ...pinned,
    repo,
    noLedger: true as const,
    files: { ...OWN_FILES, "work/own/ledger.jsonl": rounds(local("item-70")) },
  };
  return [
    { name: `${name}: pr-41 without rounds`, repo, ref: "pr-41" },
    { name: `${name}: bare number`, repo, ref: "41" },
    {
      name: `${name}: bare number at its cap`,
      repo,
      ref: "41",
      ledger: rounds(pull),
      ...(other ? { expected: { exit: 1, reason: "escalation review hold" } } : {}),
    },
    { name: `${name}: issue URL`, repo, ref: ISSUE },
    {
      name: `${name}: issue URL, rounds of the pull request`,
      repo,
      ref: ISSUE,
      ledger: rounds(pull),
      ...(other ? UNPROVEN : OTHER_ROWS),
    },
    { ...capped, name: `${name}: assets at the cap`, extra: ["--assets", "own/assets.yaml"] },
    {
      ...capped,
      name: `${name}: absolute assets at the cap`,
      extra: ["--assets", "{work}/own/assets.yaml"],
    },
    { ...capped, name: `${name}: catalog at the cap`, extra: ["--catalog", CATALOG] },
    {
      ...capped,
      name: `${name}: another catalog at the cap`,
      extra: ["--catalog", "own/catalog.yaml"],
      expected: { exit: 1, reason: "escalation catalog override" },
    },
    {
      ...capped,
      name: `${name}: assets and catalog at the cap`,
      extra: ["--catalog", CATALOG, "--assets", "own/assets.yaml"],
    },
    {
      ...capped,
      name: `${name}: assets at the cap, orchestrator`,
      extra: ["--assets", "own/assets.yaml"],
      orchestrator: true,
    },
    {
      ...beside,
      name: `${name}: the ledger beside the assets at the cap`,
      extra: ["--assets", "own/assets.yaml"],
    },
    {
      ...capped,
      name: `${name}: assets with a saved decision`,
      ledger: decided,
      extra: ["--assets", "own/assets.yaml"],
    },
    {
      ...capped,
      name: `${name}: assets with the escalations spent`,
      ledger: spent(local("item-70")),
      extra: ["--assets", "own/assets.yaml"],
    },
    ...["findings", "status"].flatMap((cause): Spec[] => [
      { name: `${name}: cause ${cause}`, repo, cause },
      { name: `${name}: cause ${cause} at the cap`, ...capped, cause },
      { name: `${name}: cause ${cause}, reviewer`, repo, cause, reviewer: true },
    ]),
    { name: `${name}: reviewer`, repo, reviewer: true },
    {
      name: `${name}: reviewer at the cap`,
      ...capped,
      reviewer: true,
    },
  ];
});
const placed = [...forms, ...items].map((spec): Spec => ({
  links: LINKS,
  ...spec,
  files: { ...PLACES, ...spec.files },
}));

export const cases = [...own, ...ownRefs, ...elsewhere, ...names, ...deferred, ...placed].map(
  (spec) => build({ ...spec, files: { ...FOLDERS, ...spec.files } }),
);
