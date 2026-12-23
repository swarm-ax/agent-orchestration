// `refNamesTarget` against Python (#617 B6g2b): 3,000 seeded (target, --ref) pairs through
// `normalize_canonical_target` and `_check_ref_against_target(ref_row=None)`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";

import { Defer } from "../review/report-text.ts";
import { generator } from "./forge/gh-harness.process.test.ts";
import type { Gen } from "./forge/gh-harness.process.test.ts";
import { refNamesTarget } from "./ref-target.ts";

const SCRIPTS = join(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");
const ORACLE = String.raw`
import json, sys
sys.path.insert(0, sys.argv[1])
import orch
pf = orch._sibling_module("orch_gate_identity_preflight")
gc = orch._sibling_module("orch_gate_contract")
out = []
for target, ref in json.load(sys.stdin):
    n = pf.normalize_canonical_target(target)
    out.append(bool(n) and pf._check_ref_against_target(
        gc, authority=n[0], path=n[1], item=n[2], ref_raw=ref, ref_row=None)[0])
print(json.dumps(out))
`;

const HOSTS = [
  "github.com",
  "GitHub.com",
  "gitlab.example.org",
  "git.example.com:8443",
  "h.io:0443",
  "localhost",
];
const PATHS = ["Acme/Repo", "acme/repo", "o/r", "G/sub/P", "a.b/x_y", "o/r.git", "o/./r", "x"];
const ROUTES = [
  "pull",
  "pulls",
  "Pull",
  "pull-requests",
  "merge_requests",
  "issues",
  "commit",
  "-/merge_requests",
];
const TAILS = [
  "",
  "/",
  "/files",
  "/commits/abc",
  "/commits/xyz",
  "/changes",
  "/diffs",
  "/checks",
  "/overview",
  "/blame",
  "?a=1",
  "#x",
  "?a#b",
  " x",
];
const ITEMS = ["12", "7", "1", "012", "0", "99"];

function target(gen: Gen): string {
  return `${gen.pick(HOSTS)}/${gen.pick(PATHS)}#${gen.pick(ITEMS)}`;
}

function ref(gen: Gen, from: string): unknown {
  const hash = from.lastIndexOf("#");
  const [repo, item] = [from.slice(0, hash), from.slice(hash + 1)];
  const slash = repo.indexOf("/");
  const [host, path] = [repo.slice(0, slash), repo.slice(slash + 1)];
  const id = gen.maybe(0.8, () => item) ?? gen.pick(ITEMS);
  const shape = gen.next();
  let text: string;
  if (shape < 0.15) text = `${gen.pick(["PR-", "pr-", "#", "", "PR-0"])}${id}`;
  else if (shape < 0.35)
    text = `${gen.pick([host, host.toUpperCase(), "github.com"])}/${gen.pick([path, path.toLowerCase()])}#${id}`;
  else if (shape < 0.85) {
    const scheme = gen.pick(["https", "http", "HTTPS", "ftp"]);
    const port = gen.pick(["", "", ":443", ":80", ":8443"]);
    const user = gen.pick(["", "", "", "u@"]);
    text = `${scheme}://${user}${gen.pick([host, host.toLowerCase()])}${port}/${gen.pick([path, path.toLowerCase()])}/${gen.pick(ROUTES)}/${id}${gen.pick(TAILS)}`;
  } else if (shape < 0.95) text = gen.pick(["", " ", "junk", "https://x", "a/b#1", "PR-"]);
  else return gen.pick([null, undefined, 12, ["PR-12"]]);
  text =
    gen.maybe(0.1, () => gen.pick([" ", "\t", "\n"]) + text + gen.pick(["", " ", "\n"])) ?? text;
  return gen.maybe(0.02, () => text + gen.pick(["\u00e9", "\u212a", "\u3000"])) ?? text;
}

void test("3,000 seeded --ref labels name their target as `_check_ref_against_target` decides", () => {
  const gen = generator(617_63);
  const pairs = Array.from({ length: 3000 }, () => {
    const from = target(gen);
    return [from, ref(gen, from)] as const;
  });
  const run = spawnSync("python3", ["-I", "-c", ORACLE, SCRIPTS], {
    env: {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      PYTHONIOENCODING: "utf-8",
      AO_NO_DAEMON: "1",
    },
    input: JSON.stringify(pairs.map(([from, label]) => [from, label ?? null])),
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(run.status, 0, String(run.error ?? run.stderr));
  const expected = JSON.parse(run.stdout) as boolean[];
  let deferred = 0;
  let named = 0;
  for (const [index, [from, label]] of pairs.entries()) {
    let actual: boolean;
    try {
      actual = refNamesTarget(from, label);
    } catch (error) {
      if (!(error instanceof Defer)) throw error;
      deferred++;
      continue;
    }
    assert.equal(actual, expected[index], `${from} ${JSON.stringify(label)}`);
    if (actual) named++;
  }
  assert.ok(deferred > 0 && deferred < 150, `${deferred} of 3,000 pairs deferred`);
  assert.ok(named > 150, `only ${named} labels named their target`);
});
