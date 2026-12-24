import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { close, ledger, pick, ref, row, rub, NOW } from "./builders.process.test.ts";
import {
  build,
  c,
  normalize,
  play,
  rx,
  runCases,
  tree,
  type Case,
  type Run,
} from "./harness.process.test.ts";

// The `log` flags the engine took over from argparse: each handled case against the real orch.py,
// each defer pinned by its reason.
const RUBRIC = "size=1,uncertainty=0,deps=2,consequences=1,verification=0,coordination=2";
const prefs = (body: string): string => `preferences:\n${body}`;
const UPSTREAM = prefs("  retro:\n    upstream_auto:\n      - Owner/skill\n");
const line = (fields: Record<string, unknown>): string =>
  JSON.stringify({ ts: "2025-12-31T00:00:00+00:00", repo: "r", ...fields }) + "\n";
const opened = (claim: unknown = "one"): string => line({ event: "retro", phase: "start", claim });
const finish = (claim = "one", ...extra: string[]): Run => [
  "log",
  "--event",
  "retro",
  "--repo",
  "r",
  "--claim",
  claim,
  "--now",
  NOW,
  ...extra,
];
const routed = (issue: unknown, more: Record<string, unknown> = {}): string =>
  line({ event: "retro-upstream", claim: "one", issue, ...more });
const retro = (assets: string | undefined, ...lines: string[]): Partial<Case> => ({
  home: {
    ...(assets === undefined ? {} : { "assets.yaml": assets }),
    "ledger.jsonl": lines.join(""),
  },
});

const EFFECTIVE = [
  "claude:claude-opus-5-5@high",
  "claude/claude-opus-5-5 @ HIGH",
  "OpenAI:GPT-6.3-Astra@low",
  "openai:gpt-6.3-astra@none",
  "Some:Gemini Neon@max",
  "agy:gemini-4-orchestrator-neon@ultra",
  "openrouter:anthropic/claude-opus-5-5@medium",
  "openrouter:vendor/unlisted-model@medium",
  "claude:us.anthropic.claude-opus-5-5-v1:0@xhigh",
  "p:Unlisted_Model.v2@low",
];
const picked = ledger(row({}));

const cases: Case[] = [
  c("select with a rubric", [pick({}, "--rubric", RUBRIC)], { has: rx`"rubric":\{"size":1,` }),
  c("select with a rubric in any order and spacing", [
    pick(
      {},
      "--rubric",
      " coordination = 2,size=0,deps=0,uncertainty=1,consequences=0,verification=0",
    ),
  ]),
  c("select then complete inherits the rubric", [pick({}, "--rubric", RUBRIC), close()]),
  c("select on the default tier", [pick({}, "--service-tier", "default")]),
  c("select on the ultrafast tier", [pick({}, "--service-tier", "ultrafast")], {
    has: rx`"service_tier":"ultrafast","quota_multiplier":null`,
  }),
  ...EFFECTIVE.map((spec) =>
    c(`complete --effective ${spec}`, [close({}, "--effective", spec)], {
      ...picked,
      has: rx`"effective":"`,
    }),
  ),
  c("complete --effective without a select", [
    [
      "log",
      "--role",
      "reviewer",
      ...ref(),
      "--repo",
      "r",
      "--outcome",
      "ok",
      "--now",
      NOW,
      "--effective",
      "p:m@low",
    ],
  ]),
  c("friction with another skill component", [rub({ component: "skill:other" })], {
    has: rx`"ref_identity"`,
  }),
  c("friction with a skill component", [rub({ component: "skill:agent-orchestration" })], {
    has: rx`"component":"skill:agent-orchestration"`,
  }),
  c("friction with the project component", [rub({ component: "project" })]),
  c("friction into another ledger", [rub({ ledger: "other.jsonl" })]),
  c("friction into an existing ledger", [rub({ ledger: "other.jsonl" })], {
    work: { "other.jsonl": line({ event: "friction" }) },
  }),
  c("friction help", [["log", "--event", "friction", "--help"]]),
  c("friction short help", [["log", "--event", "friction", "-h"]]),
  c("retro help", [["log", "--event", "retro", "--help"]]),
  c("closing the open retro", [finish()], {
    ...retro(undefined, opened()),
    has: rx`"event":"retro","repo":"r","claim":"one"`,
  }),
  c("closing an empty ledger", [finish()]),
  c("closing a replaced claim", [finish("two")], retro(undefined, opened())),
  c("closing twice", [finish(), finish()], retro(undefined, opened())),
  c("closing with upstream routes and none filed", [finish()], retro(UPSTREAM, opened())),
  c(
    "closing reports the routed issues",
    [finish()],
    retro(
      UPSTREAM,
      opened(),
      routed("https://github.com/owner/skill/issues/9"),
      routed("https://github.com/owner/skill/issues/10"),
      routed("https://github.com/owner/skill/issues/9"),
      routed("https://github.com/owner/skill/issues/1", { claim: "other" }),
      routed("https://github.com/owner/skill/issues/2", { repo: "other" }),
      routed(7),
    ),
  ),
  c(
    "closing reports routed issues without routes",
    [finish()],
    retro(undefined, opened(), routed("https://example.org/issues/1")),
  ),
];

type Pinned = [name: string, run: Run, reason: RegExp, more?: Partial<Case>];
const attempt = (...extra: string[]): Run => pick({}, ...extra);
const pinned: Pinned[] = [
  ["a rubric on a complete", close({}, "--rubric", RUBRIC), rx`--rubric off a select`, picked],
  ["a short rubric", attempt("--rubric", "size=1"), rx`the rubric is refused`],
  ["a tier that needs the catalog", attempt("--service-tier", "fast"), rx`service tier`],
  ["an unknown tier", attempt("--service-tier", "slow"), rx`service tier`],
  ["a tier on a complete", close({}, "--service-tier", "default"), rx`service tier`, picked],
  ["--effective on a select", attempt("--effective", "p:m@low"), rx`--effective off a complete`],
  ["an invalid --effective", close({}, "--effective", "p:m"), rx`--effective is refused`, picked],
  [
    "--effective @unknown",
    close({}, "--effective", "p:m@unknown"),
    rx`--effective is refused`,
    picked,
  ],
  ["--selection", close({}, "--selection", "x"), rx`flag needs argparse`, picked],
  ["a component Python refuses", rub({ component: "Skill:X" }), rx`component`],
  ["a component on a select", attempt("--component", "project"), rx`friction flag`],
  ["a ledger on a select", attempt("--ledger", "o.jsonl"), rx`friction flag`],
  ["a ledger in a missing folder", rub({ ledger: "no/o.jsonl" }), rx`ledger folder`],
  ["a ledger path with ..", rub({ ledger: "../work/o.jsonl" }), rx`ledger path needs Python`],
  ["a ledger path with a slash", rub({ ledger: "o.jsonl/" }), rx`ledger path needs Python`],
  ["a ledger path with a tilde", rub({ ledger: "~/o.jsonl" }), rx`ledger path needs Python`],
  ["help among other flags", rub({}, "--help"), rx`flag needs argparse`],
  ["a claim with --phase", finish("one", "--phase", "start"), rx`--phase with --claim`],
  ["a claim with --if-due", finish("one", "--if-due"), rx`--if-due with --claim`],
  ["deferred rows", finish("one", "--defer-rows", "1"), rx`flag needs argparse`],
  ["a claim that is not text", finish(), rx`claims need Python`, retro(undefined, opened(7))],
  [
    "a routed issue outside ASCII",
    finish(),
    rx`routed issue`,
    retro(undefined, opened(), routed("https://github.com/o/é/issues/1")),
  ],
];

await runCases(cases);

await test("friction takes an absolute --ledger", () => {
  const base = mkdtempSync(join(tmpdir(), "ledger-abs-"));
  const box = join(base, "box");
  try {
    const spec = c("absolute", [rub({ ledger: join(box, "work", "abs.jsonl") })]);
    const port = play(spec, box, true);
    const python = play(spec, box, false);
    assert.deepEqual(port.results, python.results);
    assert.deepEqual(normalize(port.files), normalize(python.files));
    assert.match(python.files["work/abs.jsonl"] ?? "", rx`"event":"friction"`);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

for (const [name, run, reason, more] of pinned)
  await test(`defers ${name}`, () => {
    const base = mkdtempSync(join(tmpdir(), "ledger-flags-"));
    try {
      const spec = c(name, [run], more);
      const port = play(spec, join(base, "box"), true);
      assert.equal(port.results[0]?.stdout, "defer");
      assert.match(port.results.map((outcome) => outcome.stderr).join(""), reason);
      build(spec, join(base, "box"));
      assert.deepEqual(tree(join(base, "box")), port.files, "a defer must not write");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
