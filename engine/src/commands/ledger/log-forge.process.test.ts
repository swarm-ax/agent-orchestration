import { symlinkSync } from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { NO_CORE, ref, row, rub, ledger } from "./builders.process.test.ts";
import {
  c,
  checkout,
  d,
  fin,
  git,
  runCases,
  sel,
  type Box,
  type Case,
} from "./harness.process.test.ts";

// `log --event friction|complete` with a forge ref or a pull request URL, against the real orch.py.
const remote =
  (...urls: string[]) =>
  (box: Box): void => {
    checkout(box);
    urls.forEach((url, at) => git(box, "remote", "add", at === 0 ? "origin" : `r${at}`, url));
  };
const hub = remote("https://github.com/O/R.git");
const SHORT = "github.com/o/r#5";
const URL = "https://github.com/o/r/pull/5";
const ISSUE = "https://github.com/O/R/issues/7";
const fact = (kind: string, route = ""): string =>
  `"ref_identity":{"version":1,"authority":"github.com","repo_path":"o/r","kind":"${kind}","item_id":"5","proof":{"fetch":"github.com/o/r"${route}}}`;
const text = (value: string): RegExp => pythonRegex(value.replaceAll(SPECIAL, String.raw`\$&`));
const SPECIAL = pythonRegex(String.raw`[{}[\]().*+?^$|\\]`, "g");
const done = (name: string, extra: string[] = [], over = {}) =>
  fin({ ...NO_CORE, ...over }, ...ref(name), ...extra);
/** A select under `stored`, as Python would have written it, with `identity`. */
const picked = (stored: string, identity?: object) =>
  row({ ref: stored, ...(identity === undefined ? {} : { ref_identity: identity }) });
const UNVERIFIED = {
  version: 1,
  kind: "unverified",
  item_kind: "unknown",
  item_id: "5",
  claim: "",
};

const spellings = [
  SHORT,
  "GitHub.com/O/R#5",
  "o/r#5",
  "O/R#5",
  "github.com/o/r.git#5",
  "github.com/other/repo#5",
  "example.org/o/r#5",
  "group/sub/project#123456789",
  `github.com/${"o".repeat(40)}/${"r".repeat(40)}#5`,
  `${"a".repeat(57)}/bc#5`,
  URL,
  ISSUE,
  "https://github.com/x/y/pull/9",
];

const cases: Case[] = [
  c("friction keeps the forge fact of a fetch remote", [rub({ ref: SHORT })], {
    setup: hub,
    has: text(`"ref":"github.com-o-r#5",`),
  }),
  c("friction stamps the pr kind", [rub({ ref: SHORT })], { setup: hub, has: text(fact("pr")) }),
  c("friction with a URL", [rub({ ref: URL })], {
    setup: hub,
    has: text(fact("pr", `,"route":"pull"`)),
  }),
  ...spellings.flatMap((name) =>
    [hub, remote("git@github.com:o/r.git", "git@example.org:o/r.git"), checkout].map((setup, at) =>
      c(`friction ${name} in checkout ${at}`, [rub({ ref: name })], { setup }),
    ),
  ),
  ...spellings.map((name) =>
    c(`friction ${name} without --repo`, [rub({ ref: name, repo: null })], {
      setup: remote("https://github.com/o/r.git"),
    }),
  ),
  ...spellings.map((name) => c(`friction ${name} outside a checkout`, [rub({ ref: name })])),
  c(
    "friction with a URL glued and defaults",
    [rub({ ref: null, category: null }, `--ref=${URL}`)],
    {
      setup: hub,
    },
  ),
  ...[SHORT, URL, "item-1"].flatMap((name) =>
    ["mcp:launch:ab12", "a%2Fb", "has space", "a".repeat(201)].map((run) =>
      c(
        `friction ${name} with --run-id ${JSON.stringify(run)}`,
        [rub({ ref: name }, "--run-id", run)],
        { setup: hub },
      ),
    ),
  ),
  c(
    "friction with a run id beside an issue",
    [rub({ ref: SHORT }, "--issue", "#7", "--run-id", "t-1")],
    {
      setup: hub,
      has: text(`"issue":"#7","run_id":"t-1","ref_identity":`),
    },
  ),
  // complete
  ...spellings.flatMap((name) =>
    [hub, checkout].map((setup, at) =>
      c(
        `complete ${name} without a select in checkout ${at}`,
        [
          done(name, [], {
            complexity: "hard",
            risk: "low",
            provider: "p",
            model: "m",
            effort: "low",
          }),
        ],
        { setup },
      ),
    ),
  ),
  c("complete finds the kept label", [done(SHORT)], {
    setup: hub,
    ...ledger(picked(SHORT)),
    has: text(`"ref":"${SHORT}","ref_identity":{"version":1,"kind":"unverified"`),
  }),
  c("complete copies the fact of its select", [done(SHORT)], {
    setup: hub,
    ...ledger(
      picked(SHORT, {
        version: 1,
        authority: "github.com",
        repo_path: "o/r",
        kind: "pr",
        item_id: "5",
        proof: { fetch: "github.com/o/r" },
      }),
    ),
    has: text(fact("pr")),
  }),
  c("complete with outcome quota infers its class", [done(SHORT, [], { outcome: "quota" })], {
    setup: hub,
    ...ledger(picked(SHORT)),
  }),
  c("complete prefers the exact ref over the cleaned one", [done("o/r#5")], {
    setup: checkout,
    ...ledger(picked("o-r#5"), picked("o/r#5")),
    has: text(`"ref":"o/r#5",`),
  }),
  c("complete takes the cleaned ref", [done("o/r#5")], {
    setup: checkout,
    ...ledger(picked("o-r#5")),
    has: text(`"ref":"o-r#5",`),
  }),
  c("complete falls back to the legacy key of a kept label", [done(SHORT)], {
    setup: hub,
    ...ledger(picked("github.com-o-r#5")),
    has: text(`"ref":"github.com-o-r#5",`),
  }),
  c("complete ignores a legacy attempt already closed", [done(SHORT)], {
    setup: hub,
    ...ledger(
      picked("github.com-o-r#5"),
      row({ ref: "github.com-o-r#5", event: "complete", outcome: "ok" }),
    ),
    has: text(`"select_missing":true`),
  }),
  c(
    "friction keeps the forge fact of a remote repository named -",
    [rub({ ref: "github.com/o/-.git#5" })],
    {
      setup: remote("https://github.com/o/-"),
      has: text(`"repo_path":"o/-",`),
    },
  ),
  c(
    "complete drops the edge dash of a cut legacy key",
    [
      done(`https://github.com/${"o".repeat(20)}/${"r".repeat(24)}/pull/5`, [], {
        role: "reviewer",
      }),
    ],
    {
      setup: hub,
      ...ledger(
        row({
          role: "reviewer",
          ref: `https:-github.com-${"o".repeat(20)}-${"r".repeat(24)}-`.slice(0, 63),
        }),
      ),
    },
  ),
  c("complete of a URL under its cleaned label", [done(URL)], {
    setup: hub,
    ...ledger(picked("https:-github.com-o-r-pull-5")),
  }),
  c("a second complete of a forge ref warns", [done(SHORT), done(SHORT)], {
    setup: hub,
    ...ledger(picked(SHORT, UNVERIFIED), picked(SHORT)),
  }),
  d("complete whose select holds another identity", [done(SHORT)], {
    setup: hub,
    ...ledger(picked(SHORT, UNVERIFIED)),
  }),
  c("complete of a verified URL ref with --full", [done(URL, ["--full"])], { setup: hub }),
  c(
    "complete of a verified URL ref with --full and --repo",
    [done(URL, ["--full", "--repo", "o/r"])],
    {
      setup: hub,
    },
  ),
  c("complete of a verified issue URL with --full", [done(ISSUE, ["--full"])], { setup: hub }),
  c(
    "complete of a verified URL ref with --full reports inherited fields",
    [done(URL, ["--full"])],
    {
      setup: hub,
      ...ledger(picked("https:-github.com-o-r-pull-5")),
    },
  ),
  c("complete of a verified short forge ref with --full", [done(SHORT, ["--full"])], {
    setup: hub,
  }),
  d("complete of an unverified URL ref with --full defers untouched", [done(URL, ["--full"])]),
  d("complete of an unverified short forge ref with --full defers untouched", [
    done(SHORT, ["--full"]),
  ]),
  d(
    "complete of a verified non-GitHub short forge ref with --full defers untouched",
    [done("example.org/o/r#5", ["--full"])],
    {
      setup: remote("https://example.org/o/r.git"),
    },
  ),
  d(
    "complete of a verified URL ref with --full and an unsafe lock defers untouched",
    [done(URL, ["--full"])],
    {
      setup: (box) => {
        hub(box);
        symlinkSync("missing", join(box.home, "ledger.jsonl.write.lock.sqlite-wal"));
      },
    },
  ),
  // defer: spellings the port does not model, and the events it leaves to Python
  ...[
    "https://u:p@github.com/o/r/pull/5",
    "https://github.com/o/r/pull/5?x=1",
    "https://github.com/o/r/pull/5#note",
    "https://github.com/o/r/pull/5/files",
    "https://github.com/o/r.git/pull/5",
    "https://github.com/o/../pull/5",
    "http://github.com/o/r/pull/5",
    "https://GitHub.com/o/r/pull/5",
    "https://gitlab.com/o/r/pull/5",
    "https://github.com/o/r/pull/05",
    "github.com:443/o/r#5",
    "o/r#A1",
    "o/r#05",
    "o//r#5",
    "o/./r#5",
    "o/r#5 ",
    "~/o#5",
    "/o/r#5",
    "https://github.com/o/-/pull/5",
    "github.com/o/-#5",
  ].flatMap((name) => [
    d(`friction defers ${name}`, [rub({ ref: name })], { setup: hub }),
    d(`complete defers ${name}`, [done(name)], { setup: hub }),
  ]),
  d("select of a forge ref", [sel({}, ...ref(SHORT))], { setup: hub }),
  d("select of a URL", [sel({}, ...ref(URL))], { setup: hub }),
  d("revert of a forge ref", [["log", "--event", "revert", "--ref", SHORT]], { setup: hub }),
  c("a URL beside a URL ref", [rub({ ref: URL, note: `see ${URL}` })], { setup: hub }),
];

await runCases(cases);
