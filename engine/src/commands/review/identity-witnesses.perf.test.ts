import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import {
  classifySpelling,
  discoverRowKeys,
  sharesDirectWitness,
  supportsWitnesses,
  witnessToken,
} from "./identity-witnesses.ts";
import type { Row } from "./projection.ts";

const oracle = `
import json, sys
from types import SimpleNamespace
from orch_gate_identity_scope import _direct_spelling_witness, _scope_valid_text, _scope_clean_spelling
import orch_gate_contract as contract
import orch_gate_identity_sources as sources
import orch_gate_identity_scope as scope
from orch_ledger_fields import _clean_ref

def derive(row, raw=None):
    return sources.derive(contract, row, lambda: None, _clean_ref, raw=raw)

def keys(row):
    return list(map(sorted, scope._extract_keys(row)))

for raw, row in json.load(sys.stdin):
    req, cand = derive({}, raw), derive(row)
    request = SimpleNamespace(row=req, raw_ref=raw)
    stream = [SimpleNamespace(row=cand, raw_ref=row.get("ref"), event=row.get("event"))]
    direct_info = {idx: _direct_spelling_witness(request.row, e.row) for idx, e in enumerate(stream)}
    if _scope_valid_text(request.raw_ref):
        projected_url = (_scope_clean_spelling(request.raw_ref) if "://" in request.raw_ref
                         and ("?" in request.raw_ref or "#" in request.raw_ref) else None)
        for idx, entry in enumerate(stream):
            if projected_url and entry.raw_ref == projected_url and not direct_info[idx][0]:
                direct_info[idx] = (True, True, ("__prefix__",))
            if entry.event == "escalate" and entry.raw_ref == request.raw_ref and not direct_info[idx][0]:
                direct_info[idx] = (True, False, ())
    label = row.get("ref", "")
    print(json.dumps([keys(req), keys(cand), direct_info[0][0], sources.spelling(label), sources.token(label)]))
`;

type Pair = [string, Row];
const forge = "github.com/acme/widget#1";
const url = "https://github.com/acme/widget/pull/";
const long = "https://github.com/acme/" + "w".repeat(50) + "/pull/1";
const prefix = "a".repeat(64);

function* fixed(): Generator<Pair> {
  // ID1–17, projected onto the fields read by discovery.
  for (const ref of [
    "github.com/acme/widget#42",
    url + "42",
    "acme/widget#42",
    "github.com/Acme/Widget#42",
    "github.com/acme/widget.git#42",
    "other.org/acme/widget#42",
    "#42",
    "PR-42",
  ])
    yield [url + "42", { ref }];
  yield ["github.com/acme/widget#7", { ref: "acme-Widget#7", ref_identity: { item_id: "7" } }];
  yield [url + "7", { ref: "github.com/acme/widget#7", event: "review-cap" }];
  yield ["PR-7", { ref: "PR-7" }];
  for (const ref of [
    "github.com/user/widget#1",
    "github.com/acme/other#1",
    forge,
    "plan-x",
    "plan-old",
    "pr_1",
  ])
    yield [forge, { ref, event: "self-review" }];
  yield [forge, { ref_identity: { item_id: "1" } }];
  yield ["PR-1", { ref: "PR-1", ref_identity: { claim: "PR 1" } }];
  yield ["feat-x", { ref: "feat-x", ref_identity: { local_id: "feat-x" } }];
  for (const ref of [
    "foo/PULL",
    "foo/Pull/",
    "foo/ISSUES",
    "foo/PULLS",
    "foo/PULL-REQUESTS",
    "foo/MERGE_REQUESTS",
    "foo/PULL\n",
  ])
    yield ["foo-PULL", { ref }];
  yield [
    url + "1#discussion_r123",
    { ref: "https:-github.com-acme-widget-pull-1#discussion_r123" },
  ];
  yield [url + "1?x=1", { ref: "https:-github.com-acme-widget-pull-1-x-1" }];
  yield [
    "https://github.com/acme/widget?foo=bar",
    { ref: "https:-github.com-acme-widget-foo-bar" },
  ];
  yield [
    "https://github.com/acme/widget?foo=bar\n",
    { ref: "https:-github.com-acme-widget-foo-bar" },
  ];
  yield ["https://a?" + prefix, { ref: "https:-a-" + "a".repeat(55) }];
  // ID18–20
  for (const ref of [
    "item",
    "foo@bar",
    "foo?bar",
    "foo/pull",
    "foo/pull/",
    "a/pull/1",
    "a/PULL/1",
    "a/pull/./1",
    "a/issues/1",
    "a/pulls/1",
    "a/pull-requests/1",
    "a/merge_requests/1",
    "a-pull-1",
    "fix/handle-issues-12",
    "a/b-pull-1",
    "feature/auto-pull-requests-5",
    "x/y-merge_requests-3",
    "docs/fix-pull-1-files",
    "fix/x-pull-abc",
    "github.com/acme/widget-pull-1",
    "a/pull-x",
    "a/pull-1",
    "fix pull 1",
    "a" + " ".repeat(62) + "b",
    "feat-x",
    "feat/x",
    "fix login",
    "item-7",
    "fix/x-pulls",
    "fix/x-issue-12",
    "Feature-X",
    "a-pull",
    "pull-1",
  ]) {
    yield [ref, { ref }];
    yield [ref, { ref: "#1" }];
  }
  for (const ref of ["acme/widget#feat-x", "a-pull-feat-x", "a/pull/feat-x"])
    yield ["feat-x", { ref }];
  for (const ref of ["/PULL/42", "-PULL-42", "x/pull/./42", "x/issues/42/pull/2"])
    yield ["42", { ref }];
  // ID21–25
  for (const ref of [
    "x/pull/%31",
    "x/pull/./%31",
    "x/issues/%31",
    "x/pull/%30%31",
    "x/pulls/%31/files",
    "x/pull/%31?a=b",
    "x-pull-%31-files",
    "a-pull-pull-1",
  ])
    for (const raw of [forge, url + "1", "PR-1", "#1", "1"]) yield [raw, { ref }];
  for (const claim of ["acme/widget#1", "a/pull/%31"])
    yield [forge, { ref: "unrelated", ref_identity: { claim, item_id: "" } }];
  for (const local_id of ["./feat-x", "/tmp/feat-x", "~u/feat-x", "C:\\feat-x"])
    yield ["feat-x", { ref: "other-lbl", ref_identity: { local_id } }];
  yield ["feat-x", { ref: "feat/x" }];
  yield [long, { ref: long.slice(0, 64) }];
  yield [long, { ref: "https:-github.com-acme-" + "w".repeat(41) }];
  yield [prefix + "-raw", { ref: prefix }];
  yield [prefix + "-raw", { ref: prefix + "-other" }];
  yield [prefix + "-raw", { ref: "other", ref_identity: { local_id: prefix } }];
  yield ["foo/pull\n", { ref: "foo/pull\n" }];
  yield ["feat/x", { event: "escalate", ref: "feat/x" }];
  for (const event of ["escalate", "review-round"]) yield ["item", { event, ref: "item" }];
  for (const event of ["implementation", "review-round"])
    yield [forge, { event, ref: "plan-x", ref_identity: { local_id: "plan/x" } }];
}

function* generated(): Generator<Pair> {
  const values = [
    "",
    "item",
    "0",
    "001",
    "PR-007",
    "./7",
    "../2",
    "~u/a",
    "C:\\a",
    "a@b#1",
    "a?b",
    "a#./7",
    "x-pull-7",
    "x/pull/%33",
    "bad\n",
    prefix,
  ];
  let i = 0;
  for (const route of ["pull", "PullS", "ISSUES", "pull-requests", "Merge_Requests"])
    for (let digit = 0; digit < 10; digit++)
      for (const tail of [
        "%3" + digit,
        "./%30%3" + digit,
        "007",
        "7-files",
        "7-commits-aB",
        "7-checks",
        "7-overview",
        "7-diffs",
        "7-changes",
        "7-FILES",
        "7?x",
        "7#8",
      ])
        for (const ref of [
          `x/${route}/${tail}`,
          `https://a/b/${route}/${tail}`,
          `x-pull-${route}-${tail}`,
          values[Math.floor(i / 4) % 16] ?? "",
        ]) {
          const local_id = values[(i * 7 + 1) % 16],
            claim = values[Math.floor(i / 16) % 16],
            item_id = values[(Math.floor(i / 7) + 2) % 16];
          yield [
            i++ % 3 === 0 ? ref : String(digit),
            { ref, ref_identity: { local_id, claim, item_id } },
          ];
        }
}

function keys(value: ReturnType<typeof discoverRowKeys>) {
  return [value.items, value.spellings, value.prefixes].map((set) => [...set].sort());
}

void test("ID26: discovery and direct witnesses match Python", (t) => {
  const pairs = [...fixed(), ...generated()];
  t.diagnostic(`${pairs.length} pairs`);
  assert.ok(pairs.length >= 2000);
  const result = spawnSync("python3", ["-B", "-c", oracle], {
    cwd: new URL("../../../../skills/agent-orchestration/scripts/", import.meta.url),
    input: JSON.stringify(pairs),
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  const expected = result.stdout.trimEnd().split("\n");
  assert.equal(expected.length, pairs.length);
  for (const [i, [raw, row]] of pairs.entries()) {
    assert.ok(supportsWitnesses(row, raw));
    const req = discoverRowKeys({}, raw),
      cand = discoverRowKeys(row);
    const label = typeof row.ref === "string" ? row.ref : "";
    const { shape, route, parts } = classifySpelling(label);
    assert.deepEqual(
      [
        keys(req),
        keys(cand),
        sharesDirectWitness(req, cand, row.event, row.ref, raw),
        [shape, route, parts],
        witnessToken(label),
      ],
      JSON.parse(expected[i] ?? ""),
      JSON.stringify([raw, row]),
    );
  }
});

void test("non-ASCII input needs Python even when a claim would be ignored", () => {
  assert.equal(supportsWitnesses({}, "\uFEFF" + forge), false);
  assert.equal(supportsWitnesses({ ref: "é" }), false);
  for (const key of ["local_id", "claim", "item_id"])
    assert.equal(supportsWitnesses({ ref_identity: { [key]: "é" } }), false);
});

void test("long internal separators and dashes finish within one second", () => {
  const start = performance.now();
  assert.deepEqual(classifySpelling("/".repeat(50_000) + "x///").parts, ["x"]);
  const raw = "x" + "-".repeat(50_000) + "y";
  assert.equal(
    sharesDirectWitness(
      discoverRowKeys({}, raw),
      discoverRowKeys({ ref: prefix }),
      "review-round",
      prefix,
      raw,
    ),
    false,
  );
  // timing-exception: no-wall-clock-assertions #2231 Guard witness matching on pathological spellings against superlinear work.
  assert.ok(performance.now() - start < 1000);
});
