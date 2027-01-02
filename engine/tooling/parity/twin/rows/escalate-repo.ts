// `escalate --repo`: argparse reads it as `--repo-name`, but a value that names a directory is the
// checkout (#3623). Every form answers like Python; the one that reads another user's home defers.
import {
  build,
  local,
  PULL,
  pull,
  rounds,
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
  expected: { exit: 1, reason: "--repo in another user's home" },
}));

export const cases = [...own, ...ownRefs, ...elsewhere, ...names, ...deferred].map((spec) =>
  build({ ...spec, files: { ...FOLDERS, ...spec.files } }),
);
