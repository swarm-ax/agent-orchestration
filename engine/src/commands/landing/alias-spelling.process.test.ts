import assert from "node:assert/strict";
import { test } from "node:test";

import { answers, three, type Call, type Host, type Kit } from "./alias-evidence-fixture.test.ts";

const says = {
  alias: "whether to map candidate to example",
  move: "if the owner confirms this repository move, add",
  retry: '"$REVIEW_BASE"',
  correction: "correct-identity",
};
type Answer = keyof typeof says;
type Cell = [cell: string, answer: Answer, host: Host, call: Omit<Call, "host">];
type Spell = (k: Kit) => string;

const upper: Spell = (k) => k.target.replace("org/demo", "Org/Demo");
const git: Spell = (k) => k.target.replace("#", ".git#");
const port: Spell = (k) => k.target.replace("/", ":443/");
const short: Spell = (k) => k.path + ".git#7";
const padded: Spell = (k) => k.target.replace("#7", "#007");

const own = (k: Kit) => [k.row()];
const reviews = (k: Kit) => three((run_id) => k.row({ result: "clean", run_id }));
const moved = (k: Kit) => [
  k.row({ ref: k.target.replace(k.path, "other/path"), ref_identity: undefined }),
];

// Without a forge, `--ref` is the only name of the request.
const absent = (ref: Spell, rows: Call["rows"], more: string[] = []) => ({
  source: "absent" as const,
  ref,
  rows,
  more,
});
const refs: Cell[] = [
  ["--ref REPO.git#7, a finding", "alias", "github", absent(git, own)],
  ["--ref REPO.git#7, a finding, --plan", "alias", "github", absent(git, own, ["--plan"])],
  ["--ref REPO.git#7, clean reviews", "alias", "github", absent(git, reviews)],
  ["--ref REPO.git#7, a moved repository", "move", "github", absent(git, moved)],
  ["--ref REPO.git#7, a moved repository", "move", "forge", absent(git, moved)],
  [
    "--ref Repo.git#7, a finding",
    "alias",
    "github",
    absent((k) => git({ ...k, target: upper(k) }), own),
  ],
  ["--ref PATH.git#7, a moved repository", "move", "github", absent(short, moved)],
  ["--ref PATH.git#7, a moved repository", "move", "forge", absent(short, moved)],
  ["--ref REPO#007, a moved repository", "correction", "github", absent(padded, moved)],
];

// Python folds a GitHub `--target` before it asks the forge.
const targets = (["live", "saved"] as const).flatMap((source): Cell[] => [
  ["--target Repo#7, a finding", "alias", "github", { source, target: upper, rows: own }],
  ["--target Repo#7, clean reviews", "alias", "github", { source, target: upper, rows: reviews }],
  ["--target Repo#7, a moved repository", "move", "github", { source, target: upper, rows: moved }],
  [
    "--target Repo#7, a finding on another spelling",
    "correction",
    "github",
    { source, target: upper, rows: (k) => [k.row({ ref: "PR-7", ref_identity: undefined })] },
  ],
]);

targets.push([
  "--target PATH#007, a finding",
  "correction",
  "forge",
  { source: "live", target: padded, ref: padded, rows: own },
]);

// The owner can write the key of `legacy_item_refs` in every spelling that the policy folds.
const owned = (key: Spell) => (k: Kit) =>
  `    legacy_item_refs: {"${key(k)}": {repo: candidate, ref: PR-7}}\n`;
const keys = (["live", "saved"] as const).flatMap((source) =>
  (["github", "forge"] as const).flatMap((host) =>
    Object.entries({
      ...(host === "github" ? { "Repo#7": upper } : {}),
      "HOST:443/PATH#7": port,
    }).map(([cell, key]): Cell => [
      `the owner's key ${cell}`,
      "alias",
      host,
      {
        source,
        assets: owned(key),
        rows: (k) => [k.row({ ref: "PR-7", ref_identity: undefined })],
      },
    ]),
  ),
);

// The action repeats the paths as Python does: the checkout as typed, and the real assets file.
const past = (k: Kit) => [k.row({ ref: "PR-7", ref_identity: undefined, repo: "oldname" })];
const paths = (["github", "forge"] as const).flatMap((host): Cell[] => [
  ["no --repo", "retry", host, { source: "live", here: true, rows: past }],
  ["a link to the assets", "move", host, { source: "live", link: true, rows: moved }],
]);

const plain = (text: string) =>
  text
    .split("\n")
    .filter((line) => !line.startsWith("advisory: "))
    .join("\n");

for (const [cell, answer, host, given] of [...refs, ...targets, ...keys, ...paths])
  void test(`alias spelling ${cell}: ${given.source} ${host}`, (t) => {
    const { python, native } = answers(t, { ...given, host });
    assert.ok(python.reply.stdout.includes(says[answer]), python.reply.stdout);
    assert.ok(native.reply.status === "handled");
    const [theirs, mine] = [plain(python.reply.stdout), plain(native.reply.stdout)];
    if (answer === "correction")
      assert.ok(mine.includes("hold landing; cannot prove which project owns this ref"), mine);
    else assert.equal(mine, theirs);
    assert.equal(native.reply.exitCode, python.reply.exitCode);
    assert.equal(native.reply.stderr, python.reply.stderr);
    assert.equal(native.wrote, python.wrote);
    assert.equal(native.calls, python.calls);
  });

// Python asks for a numeric `--target` there. Main proposes the alias, and this port does not read it yet.
void test("alias spelling a saved --target PATH#007 keeps main's alias: forge", (t) => {
  const call = { target: padded, ref: padded, rows: own };
  const { native } = answers(t, { ...call, host: "forge", source: "saved" });
  assert.ok(native.reply.status === "handled");
  assert.ok(native.reply.stdout.includes(says.alias), native.reply.stdout);
  assert.equal(native.reply.exitCode, 3);
});
