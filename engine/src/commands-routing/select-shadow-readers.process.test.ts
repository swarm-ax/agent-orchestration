import assert from "node:assert/strict";
import test from "node:test";

import { fixture } from "../../tooling/parity/select-journal-fixture.ts";
import { scanItem } from "../commands-dispatch/verdict-state.ts";
import { subjectOf } from "../commands-dispatch/verdict-subject.ts";
import { otherItems } from "../host/other-items.ts";
import { pythonRegex } from "../parity/regex.ts";

const unclaimed = {
  version: 1,
  kind: "unverified",
  item_kind: "unknown",
  item_id: "42",
  claim: "",
};
const shadowed = {
  event: "select",
  repo: "orchard",
  ref: "#42",
  ref_identity: unclaimed,
  ref_shadow: [{ reader: "cap", current: "distinct", shadow: "unresolved" }],
};
const foreign = { event: "select-floor", repo: "other-repo", ref: "#42", ref_identity: unclaimed };

await test("only a selecting reader passes shadowed picks and unclaimed foreign work", () =>
  fixture((b) => {
    const subject = subjectOf("github.com/acme/orchard#42", "orchard", new Map(), b.env);
    assert.throws(
      () => scanItem("select", [{ row: shadowed }], "turn-1", subject, undefined, true),
      pythonRegex("pull request"),
    );
    const elsewhere = otherItems({
      repo: "orchard",
      number: "42",
      alias: (name) => name,
      where: { cwd: b.work, env: b.env.env },
      selectRemotes: () => new Set<string>(),
    });
    assert.equal(elsewhere(foreign, true), "tentative");
    assert.equal(elsewhere(foreign, false), undefined);
  }));
