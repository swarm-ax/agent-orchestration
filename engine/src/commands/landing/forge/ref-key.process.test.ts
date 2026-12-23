// The landing ref key against the Python oracle (B6f1a, design K1-K9): seeded targets, linked issues and
// labels through `landing_ref_key`, `_legacy_pr_url_key` and `github_receipt_key`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";

import { Defer } from "../../review/report-text.ts";
import { parseForgeItem } from "../forge-item.ts";
import { githubReceiptKey, landingRefKey, legacyPrUrlKey } from "./entry.ts";
import { generator } from "./gh-harness.process.test.ts";
import type { Gen } from "./gh-harness.process.test.ts";

const SCRIPTS = join(import.meta.dirname, "../../../../../skills/agent-orchestration/scripts");
const ORACLE = String.raw`
import json, sys
sys.path.insert(0, sys.argv[1])
import orch_core as core
import orch_forge as forge
out = []
for ref, issues, labels in json.load(sys.stdin):
    key = forge.landing_ref_key(core, ref, issues=tuple(issues))
    receipt = forge.github_receipt_key(core, ref)
    legacy = [forge._legacy_pr_url_key(label) if isinstance(label, str) else None for label in labels]
    out.append([
        [key(label) for label in labels],
        ["#".join(pair) if pair else None for pair in legacy],
        None if receipt is None else [receipt(core, label) for label in labels],
    ])
print(json.dumps(out))
`;
const DEFERRED = "<defer>";

const HOSTS = [
  "github.com",
  "github.com",
  "github.com",
  "gitlab.example.org",
  "git.example.com:8443",
  "h:0443",
];
const OWNERS = ["acme", "Acme", "ACME", "o", "a.b", "x_y", "t~n", "a-b"];
const NAMES = ["repo", "Repo", "r.git", "a.b", "x_y", "n~m", "sub/dir"];
const IDS = ["1", "10", "07", "123", "abc", "a_b", "x.y", "1:2", "9", "0"];
const ROUTES = ["pull", "pull", "issues"];
const TAILS = ["", "", "/", "/files", "/Commits", "/changes/", "?x=1", "#y", "/blame", "#a b"];
const JUNK = [
  "",
  " ",
  "junk",
  "pr-",
  "#",
  "PR-",
  "pr-1x",
  "\t#3\n",
  "\u001c10\u001f",
  "a/b",
  "HTTPS://x/y",
];
const RARE = ["\u00e9", "\u212a", "\u3000", "\u017f"];

const flip = (gen: Gen, text: string): string =>
  gen.pick([
    text,
    text.toLowerCase(),
    text.toUpperCase(),
    text.charAt(0).toUpperCase() + text.slice(1),
  ]);

function item(gen: Gen): string {
  const host = gen.pick(HOSTS);
  const name = gen.pick(NAMES);
  // GitHub refs take two path segments, as its policy key does.
  const path = host.startsWith("github.com") && name.includes("/") ? "repo" : name;
  return `${host}/${gen.pick(OWNERS)}/${path}#${gen.maybe(0.4, () => String(1 + Math.floor(gen.next() * 200))) ?? gen.pick(IDS)}`;
}

/** One label for a target and its issues: a respelling, a URL, a slug, a number, junk or a rare text. */
function label(gen: Gen, refs: readonly string[]): unknown {
  const ref = gen.pick(refs);
  const parsed = parseForgeItem(ref);
  const [host = "h", ...rest] = (parsed?.repo ?? "h/o/r").split("/");
  const path = rest.join("/");
  const id = parsed?.itemId ?? "1";
  const name = host.split(":")[0] ?? host;
  const shape = gen.next();
  let text: string;
  if (shape < 0.15)
    text = `${flip(gen, host)}${gen.pick(["", ":443", ":0443", ":80"])}/${flip(gen, path)}${gen.pick(["", ".git"])}#${id}`;
  else if (shape < 0.3)
    text = `${flip(gen, gen.pick(["https", "http"]))}://${flip(gen, host)}${gen.pick(["", ":443", ":080"])}/${flip(gen, path)}/${gen.pick(ROUTES)}/${id}${gen.pick(TAILS)}`;
  else if (shape < 0.4) text = `${flip(gen, path)}#${id}`;
  else if (shape < 0.5)
    text = `${flip(gen, name)}${gen.pick(["-", "/"])}${flip(gen, gen.pick([...OWNERS, "x"]))}${gen.pick(["-", "/"])}${flip(gen, path.split("/").pop() ?? "")}#${id}`;
  else if (shape < 0.6)
    text = `${gen.pick(["https:-", "HTTPS:-", ""])}${flip(gen, `${host}-${path.replaceAll("/", "-")}`)}${gen.pick(["#", "-pull-", "-issues-"])}${id.replaceAll("_", "-")}`;
  else if (shape < 0.8)
    text = `${gen.pick(["", "PR-", "pr-", "#", "pr-0", "0", "Pr-"])}${gen.maybe(0.3, () => String(Math.floor(gen.next() * 300))) ?? id}`;
  else if (shape < 0.95) text = gen.pick(JUNK);
  else return gen.pick([null, 7, ["x"], { a: 1 }, true]);
  text =
    gen.maybe(0.1, () => gen.pick([" ", "\t", "\n "]) + text + gen.pick(["", " ", "\r\n"])) ?? text;
  return gen.maybe(0.02, () => text + gen.pick(RARE)) ?? text;
}

const decided = (run: () => string | null): string | null => {
  try {
    return run();
  } catch (error) {
    if (error instanceof Defer) return DEFERRED;
    throw error;
  }
};

void test("3,000 seeded labels key as `landing_ref_key`, `_legacy_pr_url_key` and `github_receipt_key` do (K1-K9)", () => {
  const gen = generator(617_62);
  const groups = Array.from({ length: 300 }, () => {
    const ref = item(gen);
    const issues = Array.from({ length: Math.floor(gen.next() * 4) }, () =>
      gen.pick([
        item(gen),
        `${ref.slice(0, ref.indexOf("#"))}#${Math.floor(gen.next() * 50)}`,
        ref.toUpperCase(),
        "#5",
        "junk",
      ]),
    );
    return [ref, issues, Array.from({ length: 10 }, () => label(gen, [ref, ...issues]))] as const;
  });
  const run = spawnSync("python3", ["-c", ORACLE, SCRIPTS], {
    env: {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      PYTHONIOENCODING: "utf-8",
      AO_NO_DAEMON: "1",
    },
    input: JSON.stringify(groups),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(run.status, 0, String(run.error ?? run.stderr));
  const expected = JSON.parse(run.stdout) as [unknown[], unknown[], unknown[] | null][];
  let deferred = 0;
  let named = 0;
  let receipts = 0;
  for (const [index, [ref, issues, labels]] of groups.entries()) {
    const target = parseForgeItem(ref);
    assert.ok(target !== undefined, ref);
    const key = landingRefKey(target, issues);
    const [keys, legacy, receipt] = expected[index] ?? [[], [], null];
    for (const [at, value] of labels.entries()) {
      const actual = decided(() => key(value));
      if (actual === DEFERRED) {
        deferred++;
        continue;
      }
      assert.equal(actual, keys[at], `${ref} ${JSON.stringify(issues)} ${JSON.stringify(value)}`);
      if (actual === ref) named++;
      if (typeof value === "string") assert.equal(legacyPrUrlKey(value), legacy[at], value);
    }
    const historic = githubReceiptKey(ref);
    assert.equal(historic === null, receipt === null, ref);
    if (historic !== null && receipt !== null) {
      receipts++;
      labels.forEach((value, at) =>
        assert.equal(historic(value), receipt[at], JSON.stringify(value)),
      );
    }
  }
  assert.ok(deferred > 0 && deferred < 150, `${deferred} of 3,000 labels deferred`);
  assert.ok(named > 500, `only ${named} labels named the target`);
  assert.ok(receipts > 50, `only ${receipts} targets had a historic key`);
});
