import { chmodSync, mkdirSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  FILL,
  IDENTITY,
  NO_CORE,
  close,
  ledger,
  pick,
  ref,
  row,
  rub,
} from "./builders.process.test.ts";
import {
  args,
  c,
  checkout,
  d,
  fifo,
  fin,
  root0,
  runCases,
  rx,
  sel,
  type Box,
  type Case,
} from "./harness.process.test.ts";

// `log --ref` (select and complete) against the real orch.py: the same exit code, stdout, stderr
// and tree. A `d` case defers (Python runs) and writes nothing.
const cases: Case[] = [
  // select --ref
  c("select with a ref", [pick()], {
    has: rx`"findings":null,"ref":"item-1","role":"reviewer","service_tier":"default","quota_multiplier":1,"ref_identity":\{"version":1,"kind":"local","namespace":"r","local_id":"item-1"\},"host_id":`,
  }),
  c("select with a ref glued by =", [sel({}, "--ref=item-2")]),
  c("select with a ref and every optional flag", [
    pick(
      { outcome: "rework" },
      "--ui",
      "--reviewer",
      "abc",
      "--findings",
      "0",
      "--unflagged",
      "2",
      "--provisional",
      "--surface",
      "conversation",
      "--failure-class",
      "tool",
    ),
  ]),
  c("select with the longest and the shortest ref", [
    sel({}, ...ref("a" + "b".repeat(62))),
    sel({}, ...ref("x")),
  ]),
  c("select with a ref of dots, underscores and hyphens", [
    sel({}, ...ref("a.b_c-d")),
    sel({}, ...ref("v1.2.3")),
    sel({}, ...ref("7days")),
    sel({}, ...ref("orch-0123456789abcdef01234567")),
  ]),
  c("select with a ref by an orchestrator", [
    sel({ role: "orchestrator" }, ...ref(), "--surface", "conversation"),
  ]),
  c("select with a ref by an implementer in a checkout", [args({}, ...ref())], {
    setup: checkout,
    has: rx`"ref":"item-1","role":"implementer","checkout_head":"[0-9a-f]{40}","service_tier"`,
  }),
  c("select with a ref never reads a corrupt ledger", [pick()], {
    home: { "ledger.jsonl": "not json\n\u0000\n[1]\n" },
  }),
  c("select with a ref next to rotated archives", [pick()], {
    home: { "ledger.jsonl.archive-0000000000000001": row({}) },
  }),
  c("two selects of one ref append twice", [pick(), pick()], {
    has: rx`^(?:\{.*"ref":"item-1".*\n){2}\Z`,
  }),
  c("select without a ref still refuses with flags missing", [
    sel({ model: null }, ...ref()),
    sel({ model: null, effort: null }, "--ref=a"),
  ]),
  // complete --ref inherits from its select
  c("complete inherits the whole selection", [pick(), close()], {
    has: rx`"event":"complete","repo":"r","surface":"subagent","complexity":"trivial","risk":"low","provider":"openai","model":"gpt","effort":"low","ui":false,"reviewer":null,"outcome":"ok","findings":null,"ref":"item-1","ref_identity":\{"version":1,"kind":"local","namespace":"r","local_id":"item-1"\},"role":"reviewer","service_tier":"default","quota_multiplier":1,"host_id"`,
  }),
  c("complete keeps what the flags say and inherits the rest", [
    pick({}, "--surface", "conversation"),
    close({ model: "opus", risk: "high" }),
  ]),
  c("complete takes the surface of its select", [pick({}, "--surface", "conversation"), close()]),
  c(
    "complete by an implementer in a checkout",
    [args({}, ...ref()), close({ role: "implementer" })],
    {
      setup: checkout,
      has: rx`"event":"complete".*"role":"implementer","checkout_head":"[0-9a-f]{40}","service_tier"`,
    },
  ),
  c("complete defaults to the implementer that selected", [
    args({ role: null }, ...ref()),
    fin({ ...NO_CORE, role: null }, ...ref()),
  ]),
  c("complete with outcome failed and its class", [
    pick(),
    close({ outcome: "failed" }, "--failure-class", "infra"),
  ]),
  c("complete with findings and the ui flag", [pick(), close({}, "--findings", "12", "--ui")]),
  c("a second complete warns and appends", [pick(), close(), close({ outcome: "rework" })], {
    has: rx`"outcome":"rework"`,
  }),
  c("a new select starts a new attempt", [pick(), close(), pick({ model: "other" }), close()]),
  c("complete without a select warns and marks it", [close({ ...FILL, role: null })], {
    has: rx`"ref":"item-1","select_missing":true,"role":"unknown","service_tier":"default","quota_multiplier":1,"ref_identity":\{"version":1,"kind":"local","namespace":"r","local_id":"item-1"\},"host_id"`,
  }),
  c("complete without a select by a named role", [close({ ...FILL, role: "orchestrator" })]),
  c("complete without a select takes only the flags it has", [close({ model: "opus" })]),
  c(
    "complete without a select by an implementer in a checkout",
    [close({ ...FILL, role: "implementer" })],
    { setup: checkout },
  ),
  c("complete finds its select among other rows", [
    pick({ model: "mine" }),
    sel({ model: "other role" }, ...ref("other")),
    sel({ role: "orchestrator", model: "orchestrated" }, ...ref(), "--surface", "conversation"),
    sel({ repo: "elsewhere", model: "foreign" }, ...ref()),
    close(),
  ]),
  c("complete reads a ledger with blank lines and rows that are not objects", [close()], {
    ...ledger("\n", "[1]\n", "null\n", "3\n", '"s"\n', "  \n", row({})),
  }),
  c("complete reads a ledger whose last row lacks its newline", [close()], {
    home: { "ledger.jsonl": row({}).slice(0, -1) },
  }),
  c("complete takes a select written without an identity", [close()], { ...ledger(row({})) }),
  c("complete takes a select written with the local identity", [close()], {
    ...ledger(row({ ref_identity: IDENTITY })),
  }),
  c("complete skips selects of another repo, ref or role", [close()], {
    ...ledger(
      row({ repo: "x", model: "x" }),
      row({ ref: "item-2", model: "y" }),
      row({ role: "orchestrator", model: "z" }),
      row({ event: "friction", model: "w" }),
    ),
  }),
  c(
    "complete takes a role that is not known as the implementer",
    [fin({ ...NO_CORE, role: "implementer" }, ...ref())],
    {
      setup: checkout,
      ...ledger(row({ role: "boss", model: "legacy" }), row({ role: undefined })),
    },
  ),
  c("complete ignores a falsy value in its select", [close()], {
    ...ledger(row({ model: "", effort: null, risk: 0, surface: "elsewhere" })),
  }),
  c("complete after a complete whose outcome is a handback", [close()], {
    ...ledger(row({}), row({ event: "complete", outcome: "incomplete" })),
  }),
  c("complete after a complete of another outcome", [close({ outcome: "rework" })], {
    ...ledger(row({}), row({ event: "complete", outcome: "ok" })),
  }),
  c("complete after a complete with no select before it", [close()], {
    ...ledger(row({ event: "complete", outcome: "ok" })),
  }),
  // defer: a --ref Python reads differently (URL credentials, forge items, paths, odd names)
  ...[
    "https://user:secret@github.com/o/r/pull/5",
    "https://github.com/o/r/pull/5?access_token=abc",
    "https://github.com/o/r/pull/5#discussion_r1",
    "http://[::1",
    "git://host/x",
    "a://b",
  ].flatMap((url) => [
    d(`select --ref ${url}`, [sel({}, ...ref(url))]),
    d(`complete --ref ${url}`, [fin({}, ...ref(url))]),
    d(`friction --ref ${url}`, [rub({ ref: url })]),
    d(`friction --ref ${url} with a note missing`, [rub({ ref: url, note: null })]),
    d(`friction --ref=${url} glued`, [rub({ ref: null }, `--ref=${url}`)]),
  ]),
  ...["https://github.com/o/r/pull/5", "o/r#5", "github.com/o/r#5"].map((name) =>
    d(`select --ref ${name}`, [sel({}, ...ref(name))]),
  ),
  // the read-first handlers would refuse these without Python's stderr advisory about the URL
  ...[
    ["--ref", "https://u:p@github.com/o/r/pull/5"],
    ["--ref=https://github.com/o/r/pull/5?access_token=x"],
  ].flatMap((flags) => [
    d(`a friction refusal that names ${flags.join(" ")}`, [
      ["log", "--event", "friction", ...flags, "--repo", "r"],
    ]),
    d(`a revert that names ${flags.join(" ")}`, [["log", "--event", "revert", ...flags]]),
  ]),
  c("friction --issue with a URL", [rub({}, "--issue", "https://github.com/o/r/issues/7")], {
    has: rx`"issue":"o/r#7"`,
  }),
  d("friction --issue with a credential URL", [
    rub({}, "--issue", "https://u:p@github.com/o/r/issues/7"),
  ]),
  c("friction note with a URL", [rub({ note: "see https://u:p@h/x" })]),
  ...[
    "Pr_5",
    "-x",
    "a:b",
    "a#b",
    "a".repeat(64),
    "a".repeat(65),
    "~/x",
    "C:x",
    "caf\u00e9",
    "a\tb",
  ].flatMap((name) => [
    d(`select --ref ${JSON.stringify(name)}`, [sel({}, "--ref", name)]),
    d(`friction --ref ${JSON.stringify(name)}`, [rub({ ref: name })]),
  ]),
  ...["a/b", "a b", ".hidden", "..", "x-"].flatMap((name) => [
    c(`select --ref ${JSON.stringify(name)}`, [sel({}, "--ref", name)]),
    c(`friction --ref ${JSON.stringify(name)}`, [rub({ ref: name })]),
  ]),
  c("a repeated --ref", [pick({}, "--ref", "again")]),
  d("an empty --ref", [sel({}, "--ref", "")]),
  d("an abbreviated --ref", [sel({}, "--re", "item-1")]),
  // A complete copies supported historical tiers and multipliers from the selection.
  ...[
    { service_tier: "fast" },
    { quota_multiplier: 2 },
    { quota_multiplier: null },
    { quota_multiplier: 1.5 },
  ].map((fields) =>
    c(`complete after a select with ${JSON.stringify(fields)}`, [close()], ledger(row(fields))),
  ),
  c("complete after a select with a multiplier spelled 1.0", [close()], {
    ...ledger(row({}).replace('"quota_multiplier":1', '"quota_multiplier":1.0')),
    has: rx`"event":"complete"[^\n]*"quota_multiplier":1\.0[,}]`,
  }),
  // defer: what a complete would copy but the port does not
  ...[
    { service_tier: "" },
    { ref_identity: { version: 1, kind: "local", namespace: "other", local_id: "item-1" } },
    { ref_identity: { version: 1, kind: "pr", authority: "x" } },
    { ref_identity: "item-1" },
    { model: 5 },
    { model: ["a"] },
    { model: "caf\u00e9" },
    { provider: "a\tb" },
    { risk: true },
  ].map((fields) =>
    d(`complete after a select with ${JSON.stringify(fields)}`, [close()], {
      ...ledger(row(fields)),
    }),
  ),
  c(
    "complete by an orchestrator after a select with an effective",
    [close({ role: "orchestrator" }, "--surface", "conversation")],
    { ...ledger(row({ role: "orchestrator", effective: "claude:opus@high" })) },
  ),
  d("complete after a complete with an outcome that is not text", [close()], {
    ...ledger(row({}), row({ event: "complete", outcome: 5 })),
  }),
  d("complete after a complete without an outcome", [close()], {
    ...ledger(row({}), row({ event: "complete", outcome: undefined })),
  }),
  c("an orchestrator's managed phase ref", [
    sel({ role: "orchestrator" }, ...ref("orch-0123456789abcdef01234567")),
  ]),
  c("an orchestrator's managed phase ref completed", [
    fin({ ...NO_CORE, role: "orchestrator" }, ...ref("orch-0123456789abcdef01234567")),
  ]),
  // defer: a ledger Python would read differently
  c("complete reads a row that is not JSON", [close()], { ...ledger(row({}), "not json\n") }),
  d("complete reads a NaN", [close()], {
    ...ledger(row({ outcome: "NaN" }).replace('"NaN"', "NaN")),
  }),
  c("complete reads CRLF", [close()], { ...ledger(row({}).replace("\n", "\r\n")) }),
  d("complete reads a bare carriage return", [close()], {
    home: { "ledger.jsonl": "\r" + row({}) },
  }),
  d("complete reads invalid UTF-8", [close()], {
    setup: (box) =>
      writeFileSync(join(box.home, "ledger.jsonl"), Buffer.from([0x7b, 0xff, 0x7d, 0x0a])),
  }),
  d("complete reads a byte order mark", [close()], {
    home: { "ledger.jsonl": "\ufeff" + row({}) },
  }),
  c("complete reads next to an archive", [close()], {
    home: { "ledger.jsonl": row({}), "ledger.jsonl.archive-0000000000000001": row({}) },
  }),
  c("complete finds its select in the newest archive", [close()], {
    home: {
      "ledger.jsonl.archive-0000000000000002": row({ model: "newest" }).trimEnd(),
      "ledger.jsonl.archive-0000000000000001": row({ model: "oldest" }),
      "ledger.jsonl.archive-3": row({ model: "misnamed" }),
    },
    has: rx`"model":"newest"`,
  }),
  c("complete warns about a complete in an archive", [close()], {
    home: {
      "ledger.jsonl.archive-0000000000000001": row({}) + row({ event: "complete", outcome: "ok" }),
      "ledger.jsonl": row({ ref: "item-2" }),
    },
  }),
  d("complete reads a damaged archive", [close()], {
    home: { "ledger.jsonl": row({}), "ledger.jsonl.archive-0000000000000001": "\r" },
  }),
  d("complete reads an integer past Python's digit limit", [close()], {
    ...ledger(
      row({}).replace('"quota_multiplier":1', `"quota_multiplier":1,"x":${"9".repeat(4301)}`),
    ),
  }),
  ...(
    [
      ["a FIFO", (path) => fifo(path)],
      ["a directory", (path) => mkdirSync(path)],
      ["a link", (path) => symlinkSync("ledger.jsonl", path)],
    ] as [string, (path: string) => void][]
  ).map(([what, make]) =>
    d(`complete with an archive that is ${what}`, [close()], {
      ...ledger(row({})),
      setup: (box) => make(join(box.home, "ledger.jsonl.archive-0000000000000001")),
    }),
  ),
  d("complete reads next to a rollup", [close()], {
    home: { "ledger.jsonl.rollup": "{}", "ledger.jsonl": row({}) },
  }),
  d("complete reads next to a rollup segment", [close()], {
    home: { "ledger.jsonl.rollup-0000000000000001": row({}) },
  }),
  c("complete with a ledger just under the rotation size", [close()], {
    setup: (box) => {
      writeFileSync(join(box.home, "ledger.jsonl"), row({}));
      truncateSync(join(box.home, "ledger.jsonl"), 2 * 1024 * 1024);
    },
  }),
  d("complete with a ledger that is a link", [close()], {
    home: { "real.jsonl": row({}) },
    setup: (box) => symlinkSync("real.jsonl", join(box.home, "ledger.jsonl")),
  }),
  d("complete with a ledger that is a link to /dev/zero", [close()], {
    setup: (box) => symlinkSync("/dev/zero", join(box.home, "ledger.jsonl")),
  }),
  d("complete with a ledger that is a FIFO", [close()], {
    setup: (box) => fifo(join(box.home, "ledger.jsonl")),
  }),
  d("complete with a ledger that is a directory", [close()], {
    setup: (box) => mkdirSync(join(box.home, "ledger.jsonl")),
  }),
  d("complete with an unreadable ledger", [close()], {
    skip: root0,
    ...ledger(row({})),
    setup: (box: Box) => chmodSync(join(box.home, "ledger.jsonl"), 0),
  }),
  d("complete with a read-only ledger", [close()], {
    skip: root0,
    ...ledger(row({})),
    setup: (box: Box) => chmodSync(join(box.home, "ledger.jsonl"), 0o444),
  }),
  d("complete with an assets directory that is a file", [close()], {
    home: { blocker: "not a directory\n" },
    assetsAt: "blocker/assets.yaml",
  }),
  c("complete with assets present", [close()], { home: { "assets.yaml": "providers: []\n" } }),
  d("complete with an order file", [close()], {
    ...ledger(row({})),
    home: { "ledger.jsonl": row({}), "ledger.jsonl.order": "M" },
  }),
  d("complete with a usage stream", [close()], {
    home: { "ledger.jsonl": row({}), "ledger.jsonl.usage.jsonl": "" },
  }),
];

await runCases(cases);
