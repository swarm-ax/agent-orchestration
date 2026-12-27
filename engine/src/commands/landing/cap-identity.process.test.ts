import { test } from "node:test";

import { capFixture, type Row } from "./cap-landing-fixture.test.ts";
import { findings, ref } from "./full-range-fixture.process.test.ts";

const REPO = "github.com/org/demo";
const REASON = "unverified ref identity";
const pr = (item_id: string, proof: Row = { fetch: REPO }): Row => ({
  version: 1,
  kind: "pr",
  authority: "github.com",
  repo_path: "org/demo",
  item_id,
  proof,
});
const claim = (item_id: string): Row => ({
  version: 1,
  kind: "unverified",
  item_kind: "unknown",
  item_id,
  claim: REPO,
});
const local = { version: 1, kind: "local", namespace: "demo", local_id: ref };
const UNPROVED: Record<string, unknown> = {
  unverified: claim("7"),
  "unverified other item": claim("8"),
  "verified other item": pr("8"),
  "proof of another repository": pr("7", { fetch: "github.com/org/other" }),
  local,
  null: null,
};
const VERIFIED: Record<string, Row> = {
  fetch: pr("7"),
  route: pr("7", { fetch: REPO, route: "pull" }),
  adapter: pr("7", { adapter: "github", target: ref }),
};

type Fixture = ReturnType<typeof capFixture>;
const final = (fx: Fixture): Row => ({ ...fx.first, run_id: "final", cap_decision: "land" });
/** Each place an own row can carry the identity that Python compares with the subject. */
const PLACES: Record<string, (fx: Fixture, id: Row) => Row[]> = {
  "single round": (fx, id) => fx.rounds(1, id),
  "limit round": (fx, id) => [...fx.rounds(1), { ...fx.rounds(2)[1], ...id }],
  "cap decision": (fx, id) => [...fx.rounds(2), fx.cap({ worker_run: "final", ...id }), final(fx)],
  "final verdict": (fx, id) => [
    ...fx.rounds(2),
    fx.cap({ worker_run: "final" }),
    { ...final(fx), ...id },
  ],
  author: (fx, id) => [
    { event: "complete", repo: "demo", ref, implementer: "alpha", run_id: "author", ...id },
    ...fx.rounds(1),
  ],
};

for (const [place, rows] of Object.entries(PLACES)) {
  void test("a verified identity stays native: " + place, (t) => {
    const fx = capFixture(t, { max_rounds: 2 });
    for (const id of Object.values(VERIFIED)) fx.parity(rows(fx, { ref_identity: id }), 0);
  });
  for (const [name, id] of Object.entries(UNPROVED))
    void test(`an unproved identity defers before the lock: ${place}, ${name}`, (t) => {
      const fx = capFixture(t, { max_rounds: 2 });
      fx.deferred(rows(fx, { ref_identity: id }), REASON);
    });
}

for (const [name, extra] of Object.entries<Row>({
  "another label": { ref: "foo" },
  "another number": { ref: "PR-8" },
  "another repository name": { ref: "foo", repo: "other" },
  "a local number": { ref: "foo", repo: "other", ref_identity: { ...local, local_id: "PR-7" } },
  "no label": { ref: undefined },
}))
  void test("a cap decision whose identity names the subject defers under " + name, (t) => {
    const fx = capFixture(t, { max_rounds: 2 });
    for (const ref_identity of [pr("7"), claim("7"), local])
      fx.deferred([...fx.rounds(1), fx.cap({ ref_identity, ...extra })], REASON);
  });

void test("a round whose identity claims the subject defers under another label", (t) => {
  const fx = capFixture(t, { max_rounds: 2 });
  const [one = {}, two = {}] = fx.rounds(2, findings);
  for (const label of ["foo", "PR-8"])
    fx.deferred([one, { ...two, ref: label, ref_identity: claim("7") }], REASON);
});

const fork = { ...pr("7", { fetch: "github.com/org/other" }), repo_path: "org/other" };

void test("the same number in a fork defers", (t) => {
  const fx = capFixture(t, { max_rounds: 2 });
  for (const repo of ["demo", "other"])
    fx.deferred([...fx.rounds(1), fx.cap({ repo, ref: "foo", ref_identity: fork })], REASON);
});

void test("evidence that names another item stays native", (t) => {
  const fx = capFixture(t, { max_rounds: 2 });
  const plan = { ...local, namespace: "other", local_id: "foo" };
  for (const extra of [
    { ref: "foo", ref_identity: pr("8") },
    { ref: "foo", repo: "other", ref_identity: plan },
  ]) {
    fx.parity([...fx.rounds(1), fx.cap(extra)], 0);
  }
  const round = { ...fx.first, ...findings, ref: "foo", ref_identity: pr("8") };
  fx.parity([...fx.rounds(1), round], 0);
});

for (const extra of [{}, { ref_identity: pr("7") }])
  void test("a pending final review without its base defers: " + Object.keys(extra).join(), (t) => {
    const fx = capFixture(t, { max_rounds: 2 });
    const slot = fx.cap(extra);
    delete slot["base"];
    fx.deferred([...fx.rounds(2), slot], "cap final range");
  });

for (const field of ["base", "head"])
  void test("a pending final review with an empty field holds natively: " + field, (t) => {
    const fx = capFixture(t, { max_rounds: 2 });
    fx.parity([...fx.rounds(2), fx.cap({ [field]: null })], 3, "review-round --cap ");
    const slot = fx.cap({ worker_run: "worker" });
    delete slot[field];
    fx.parity([...fx.rounds(2), slot], 3, "review-round --cap ");
  });
