// `classify_version` in orch_gate_version.py over every mix of ranges, targets, hashes and proofs.
import assert from "node:assert/strict";
import { test } from "node:test";

import { classifyVersion } from "./entry-l4b.ts";
import type { VersionFacts, VersionReplay } from "./entry-l4b.ts";
import { oracle, plain, scratch } from "./version-fixture.process.test.ts";

void test("every classification of two versions matches Python", (t) => {
  const { env } = scratch(t);
  const facts = (more: Partial<VersionFacts>): VersionFacts => ({
    tag: "facts",
    subject: "s",
    source: { kind: "historical", identifier: "i" },
    supplied: null,
    base: "b1",
    head: "h1",
    tree: "t1",
    target: null,
    patch: null,
    diff: "absent",
    ...more,
  });
  const lost = {
    tag: "unavailable" as const,
    missing: "m",
    endpoints: ["e"],
    recovery: "r",
  };
  const at = (ref: string) => ({ ref, tip: "x", remote: null });
  const olds = [facts({}), facts({ patch: "p", target: at("main") }), lost];
  const news = ["b1", "b2"].flatMap((base) =>
    ["h1", "h2"].flatMap((head) =>
      ["t1", "t2"].flatMap((tree) => [
        facts({ base, head, tree }),
        facts({ base, head, tree, patch: "p", target: at("main") }),
        facts({ base, head, tree, patch: "q", target: at("other") }),
      ]),
    ),
  );
  const replay = (
    forward: boolean,
    tree: string | null,
    conflict: boolean,
    unionConflict: boolean,
  ): VersionReplay => ({
    tag: "replay",
    forward,
    tree,
    conflict,
    unionConflict,
  });
  const replays = [
    null,
    lost,
    ...[true, false].flatMap((forward) =>
      [null, "", "t1", "t2"].flatMap((tree) =>
        [true, false].flatMap((conflict) =>
          [false, true].map((unionConflict) => replay(forward, tree, conflict, unionConflict)),
        ),
      ),
    ),
  ];
  const cases = olds.flatMap((old) =>
    [...news, facts({ subject: "else" }), lost].flatMap((now) =>
      replays.flatMap((proof) =>
        [false, true].flatMap((allowRewrite) =>
          [false, true].map((allowUnionConflict) => ({
            old,
            now,
            proof,
            allowRewrite,
            allowUnionConflict,
          })),
        ),
      ),
    ),
  );
  const python = oracle(
    `
v = load("orch_gate_version")
def make(x):
    if x is None: return None
    x = dict(x); tag = x.pop("tag")
    if tag == "unavailable": return v.Unavailable(x["missing"], tuple(x["endpoints"]), x["recovery"])
    if tag == "replay":
        x["union_conflict"] = x.pop("unionConflict")
        return v.VersionReplay(**x)
    source, target = v.VersionSource(**x.pop("source")), x.pop("target")
    return v.VersionFacts(source=source, target=v.VersionTarget(**target) if target else None, **x)
out = [attempt(lambda: v.classify_version(*(make(x) for x in case[:3]), allow_rewrite=case[3], allow_union_conflict=case[4])) for case in data]
`,
    cases.map(({ old, now, proof, allowRewrite, allowUnionConflict }) => [
      old,
      now,
      proof,
      allowRewrite,
      allowUnionConflict,
    ]),
    env,
  ) as unknown[];
  for (const [i, item] of cases.entries())
    assert.deepEqual(
      plain(
        classifyVersion(item.old, item.now, item.proof, item.allowRewrite, item.allowUnionConflict),
      ),
      python[i],
    );
});
