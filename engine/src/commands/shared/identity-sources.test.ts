import assert from "node:assert/strict";
import { test } from "node:test";

import { PyTypeError, PyValueError } from "../landing/forge/errors.ts";
import { pyJsonLoads, type PyObject } from "../landing/forge/py-json.ts";
import { compareSources, complete, derive, type Decoded, type Fact } from "./identity-sources.ts";
import { namesRoute, safeText, spelling, token } from "./identity-spelling.ts";

const row = (value: object) => pyJsonLoads(JSON.stringify(value)) as PyObject;
const none = () => undefined;
const from = (value: object, decoded?: Decoded, raw?: string) =>
  derive(row(value), () => decoded, { raw });
const shown = (fact: Fact) => (fact.ok ? fact.value : `!${fact.code}`);
const facts = ({ derivation: d }: ReturnType<typeof derive>) =>
  [d.namespace, d.authority, d.path, d.item, d.kind, d.route].map(shown).join(" ");
const read = (raw: string) => {
  const { shape, route, parts } = spelling(raw);
  return [shape, route ?? "-", ...parts].join(" ");
};
const table = (cases: readonly (readonly [string, string])[]) => {
  for (const [raw, expected] of cases) assert.equal(read(raw), expected, raw);
};

void test("token strips leading zeros from digits only", () => {
  assert.deepEqual(["007", "0", "000", "a-1", "0a"].map(token), ["7", "0", "0", "a-1", "0a"]);
  assert.deepEqual(["", "-1", "é", "1\n"].map(token), [undefined, undefined, undefined, undefined]);
});

void test("item URLs of GitHub, GitLab and ported hosts are web spellings", () => {
  table([
    ["https://github.com/o/r/pull/42", "web pull 42"],
    ["https://github.com/o/r/PULL/42/files", "web pull 42"],
    ["http://github.com/o/r/issues/42/", "web issues 42"],
    ["https://gitlab.com/g/sub/app/-/merge_requests/7/diffs", "web merge_requests 7"],
    ["https://git.example.com:8443/o/r/pull-requests/7", "web pull-requests 7"],
    ["https://github.com/o/r/pull/42/commits/abc123", "web pull 42"],
    ["https://github.com/o/r/pull/42/changes/ff", "web pull 42"],
    ["https://github.com/o/r/pull/42?q=1#frag", "web pull 42"],
    ["https://github.com/o/r/pull/%342", "web pull %342"],
  ]);
});

void test("navigation pages of a URL are case sensitive", () => {
  table([
    ["https://github.com/o/r/pull/42/FILES", "candidate pull 42"],
    ["https://github.com/o/r/pull/42/Commits/abc", "candidate pull 42"],
    ["https://github.com/o/r/pull/42/x", "candidate pull 42"],
  ]);
});

void test("route words in a repository name", () => {
  assert.equal(read("https://github.com/org/issues"), "candidate -");
  assert.equal(read("https://github.com/org/pull"), "candidate -");
  assert.equal(read("org/issues/"), "candidate -");
  assert.equal(read("https://github.com/issues/app/pull/1"), "candidate pull app 1");
  assert.equal(read("https://github.com/org/issues/app/pull/1"), "candidate pull app 1");
});

void test("malformed URLs stay candidates or transports", () => {
  table([
    ["httpS://github.com/o/r/pull/1", "candidate pull 1"],
    ["https://user@github.com/o/r/pull/1", "candidate pull 1"],
    ["https://github.com/o//r/pull/1", "candidate pull 1"],
    ["https://github.com/o/./r/pull/1", "candidate pull 1"],
    ["https://github.com/o/../r/pull/1", "candidate pull 1"],
    ["https://github.com/o/r/pull/./1", "candidate pull 1"],
    ["ftp://github.com/o/r/pull/1", "candidate pull 1"],
    ["https://github.com/o/r/pull/1\n", "candidate pull 1\n"],
    ["ssh://git@host/o/r.git#./main", "transport - main"],
    ["git@github.com:o/r.git#../x?y", "transport - x"],
    ["git@github.com:o/r.git", "candidate -"],
    ["why?", "candidate -"],
  ]);
});

void test("short, hash, flattened and local spellings", () => {
  table([
    ["42", "short - 42"],
    ["PR-42", "pr - 42"],
    ["pr 007", "pr - 007"],
    ["pr #007", "hash - 007"],
    ["#42", "hash - 42"],
    ["o/r#42", "hash - 42"],
    ["host:22/o/r#./42?x", "hash - 42"],
    ["org-ghrepo-pull-42", "flattened pull 42"],
    ["org-ghrepo-pull-42-files", "flattened pull 42"],
    ["org-ghrepo-PULL-42-commits-ABC", "flattened pull 42"],
    ["org-ghrepo-pull-42-FILES", "flattened pull 42-FILES"],
    ["a-pull-1-issues-2", "flattened issues 2"],
    ["o-issues-x-pull-9", "flattened pull 9"],
    ["a-pull-", "local - a-pull-"],
    ["/tmp/work/item/", "local - item"],
    ["C:\\work\\item", "local - item"],
    ["~/x", "local - x"],
    ["../a/\n", "local - \n"],
    ["x\u017f/a-pull\u017f-1", "local - x\u017f/a-pull\u017f-1"],
    ["local-1", "local - local-1"],
  ]);
  assert.ok(namesRoute("x/Pulls/1") && namesRoute("x-issues-") && !namesRoute("x/issue/1"));
  assert.deepEqual(["a", "  ", "", "a\tb", 3].map(safeText), [true, false, false, false, false]);
});

void test("a verified GitHub URL row is complete", () => {
  const target = "github.com/o/r";
  const result = from(
    {
      repo: "o",
      ref: "https://github.com/o/r/pull/42",
      ref_identity: { version: 1, kind: "pr", proof: { fetch: target } },
    },
    ["pr", target, "42"],
  );
  assert.equal(facts(result), "!unverified github.com o/r 42 pr pull");
  assert.ok(complete(result.derivation));
  assert.equal(result.derivation.authority.source.shape, "fetch");
  assert.deepEqual(result.keys, [
    "item:42",
    "spelling:https:-github.com-o-r-pull-42",
    "spelling:https://github.com/o/r/pull/42",
  ]);
});

void test("a 64-character stored ref is a truncated prefix, but still states its route", () => {
  const ref = "o-r-issues-" + "x".repeat(53);
  assert.equal(ref.length, 64);
  const cut = from({ repo: "p", ref });
  assert.deepEqual(cut.keys, [`prefix:${ref}`]);
  assert.equal(facts(cut), "!malformed !malformed !malformed !malformed !malformed issues");
  assert.deepEqual(cut.derivation.witnesses, []);
  const stated = (value: ReturnType<typeof from>) => value.derivation.witnesses.map((w) => w.value);
  assert.deepEqual(stated(from({ repo: "p", ref: ref.slice(0, 63) })), ["x".repeat(52)]);
  assert.deepEqual(stated(from({ repo: "p" }, undefined, ref)), ["x".repeat(53)]);
});

void test("64-character GitLab, local, legacy and verified rows", () => {
  const url = "https://gitlab.com/group/" + "a".repeat(22) + "/-/issues/1234567";
  assert.equal(url.length, 64);
  const lab = from({ repo: "p", ref: url });
  assert.deepEqual(lab.keys, []);
  assert.equal(shown(lab.derivation.route), "issues");
  assert.equal(shown(lab.derivation.item), "!truncated");
  const long = "w".repeat(64);
  assert.equal(shown(from({ repo: "p", ref: long }).derivation.item), "!truncated");
  const legacy = from({ repo: "p", ref: long }, ["legacy", "p", long]);
  assert.equal(shown(legacy.derivation.item), "!truncated");
  const local = from({ repo: "p", ref: long, ref_identity: { local_id: "w".repeat(70) } }, [
    "local",
    "p",
    "w".repeat(70),
  ]);
  assert.equal(shown(local.derivation.item), "w".repeat(70));
  const github = "github.com/o/r";
  const proven = from({ repo: "p", ref: long }, ["github", github, "5"]);
  assert.equal(facts(proven), "!truncated !truncated !truncated !truncated !truncated !missing");
});

void test("local rows name a namespace, legacy rows only without a dash", () => {
  const local = from({ repo: "p", ref: "task" }, ["local", "ns", "task"]);
  assert.equal(facts(local), "ns !inapplicable !inapplicable task local !missing");
  assert.ok(complete(local.derivation));
  const legacy = from({ repo: "p", ref: "a-b" }, ["legacy", "p", "a-b"]);
  assert.equal(
    facts(legacy),
    "!unverified !inapplicable !inapplicable !unverified !unverified !missing",
  );
});

void test("a local decode that contradicts the stored ref is malformed", () => {
  const result = from({ repo: "p", ref: "other" }, ["local", "p", "task"]);
  assert.equal(shown(result.derivation.route), "!malformed");
  assert.equal(shown(result.derivation.item), "!malformed");
});

void test("an unproven versioned row must say version 1 unverified", () => {
  const stated = (ref_identity: unknown) =>
    shown(from({ repo: "p", ref: "#4", ref_identity }).derivation.kind);
  assert.equal(stated({ version: 1, kind: "unverified" }), "!unverified");
  for (const fact of [
    null,
    {},
    { version: 2, kind: "unverified" },
    { version: true, kind: "unverified" },
  ])
    assert.equal(stated(fact), "!malformed");
  const float = pyJsonLoads('{"ref":"#4","ref_identity":{"version":1.0,"kind":"unverified"}}');
  assert.equal(shown(derive(float as PyObject, none).derivation.kind), "!malformed");
});

void test("an undecoded short spelling still witnesses its item", () => {
  for (const ref of ["42", "#42", "PR-42", "https://github.com/o/r/pull/42"])
    assert.equal(shown(from({ repo: "p", ref }).derivation.item), "42", ref);
  assert.equal(shown(from({ repo: "p", ref: "#042" }).derivation.item), "!unverified");
  assert.equal(shown(from({ repo: "p", ref: "PR-42" }).derivation.kind), "!unverified");
  const kind = from({ repo: "p", ref: "PR-42" }).derivation.kind;
  assert.equal(!kind.ok && kind.safeHint, "pr");
});

void test("witnesses that disagree are contradictory", () => {
  const items = from({ repo: "p", ref: "#1", ref_identity: { item_id: "2" } });
  assert.equal(shown(items.derivation.project), "p");
  assert.equal(shown(items.derivation.kind), "!contradictory");
  const routes = from({
    ref: "a-pull-1",
    ref_identity: { version: 1, kind: "unverified", claim: "a-issues-1" },
  });
  assert.equal(shown(routes.derivation.route), "!ambiguous");
  assert.equal(shown(routes.derivation.project), "!missing");
});

void test("a proof's route must agree with the label and be an identity value", () => {
  const target = "github.com/o/r";
  const proven = (route: unknown, ref = "#1") =>
    from({ repo: "p", ref, ref_identity: { version: 1, proof: { route } } }, ["pr", target, "1"]);
  assert.equal(shown(proven("pull").derivation.route), "pull");
  assert.equal(shown(proven("", "#1").derivation.route), "!missing");
  const other = proven(5, "a-pull-1");
  assert.equal(shown(other.derivation.kind), "!contradictory");
  assert.throws(() => proven(5), PyTypeError);
  for (const route of ["  ", "a\nb", "a\u2028", "a\u200b"])
    assert.throws(() => proven(route), PyValueError, JSON.stringify(route));
});

void test("keys sort by code point, not by UTF-16 unit", () => {
  const { keys } = from({ repo: "p" }, undefined, "\u{1f600}\ufb00");
  const claimed = from({ repo: "p", ref_identity: { local_id: "\u{1f600}" } }, undefined, "\ufb00");
  assert.deepEqual(
    claimed.keys.filter((key) => key.startsWith("item:")),
    ["item:\ufb00", "item:\u{1f600}"],
  );
  assert.ok(keys.includes("item:\u{1f600}\ufb00"));
});

void test("comparison separates only complete observations", () => {
  const github = (ref: string, repo: string, item: string) =>
    from({ repo: "p", ref, ref_identity: { version: 1, proof: { adapter: "github" } } }, [
      "github",
      repo,
      item,
    ]);
  const one = github("#1", "github.com/o/r", "1");
  const two = github("#2", "github.com/o/r", "2");
  assert.equal(one.derivation.authority.source.shape, "live");
  assert.equal(compareSources(one, two), "distinct");
  assert.equal(compareSources(one, github("o/r#1", "example.com/o/r", "1")), "distinct");
  assert.equal(compareSources(one, github("o/x#1", "github.com/o/x", "1")), "unresolved");
  assert.equal(compareSources(one, github("#1", "example.com/o/r", "1")), "unresolved");
  assert.equal(compareSources(one, from({ repo: "p", ref: "#2" })), "unresolved");
});
