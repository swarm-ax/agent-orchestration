import assert from "node:assert/strict";
import test from "node:test";

import { legacyLocal, scanItem } from "./verdict-state.ts";
import type { Subject } from "./verdict-subject.ts";

void test("verdict-state legacyLocal and differs resolve repo_aliases", () => {
  const aliases = new Map<string, string>([["old-demo", "demo"]]);
  const identity = { version: 1, kind: "local", namespace: "demo", local_id: "item-4" };
  const subject: Subject = {
    ref: "item-4",
    repo: "demo",
    aliases,
    identity,
    names: (label) => label.toLowerCase().includes("item-4"),
    elsewhere: () => undefined,
  };
  const legacyRow = { event: "review-round", repo: "old-demo", ref: "item-4" };
  assert.equal(legacyLocal(legacyRow, subject), true);
  assert.equal(legacyLocal({ ...legacyRow, repo: "/tmp/old-demo" }, subject), true);
  assert.equal(legacyLocal({ ...legacyRow, repo: "other-repo" }, subject), false);
  assert.equal(legacyLocal({ ...legacyRow, repo: 42 }, subject), false);
  assert.equal(legacyLocal(legacyRow, { ...subject, aliases: new Map() }), false);

  const identityRow = { ...legacyRow, ref_identity: identity };
  const scan = scanItem([{ row: identityRow }], false, subject);
  assert.equal(scan.rounds.length, 1);
  assert.equal(scan.round, false);
  assert.equal(scan.other, false);

  assert.throws(
    () => scanItem([{ row: identityRow }], false, { ...subject, aliases: new Map() }),
    (err: unknown) => err instanceof Error && err.message === "other rows name the pull request",
  );
});
