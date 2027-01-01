import assert from "node:assert/strict";
import test from "node:test";

import { repoAliases } from "../commands/landing/identity.ts";
import { parseYaml, type YamlMap } from "../core/yaml.ts";
import { scanItem } from "./verdict-state.ts";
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
  const legacyScan = (row: Record<string, unknown>, target = subject) =>
    scanItem(new Map(), [{ row }], false, target, undefined, true);
  assert.equal(legacyScan(legacyRow).rounds.length, 1);
  assert.equal(legacyScan({ ...legacyRow, repo: "/tmp/old-demo" }).rounds.length, 1);
  assert.throws(
    () => legacyScan({ ...legacyRow, repo: "other-repo" }),
    (err: unknown) => err instanceof Error && err.message === "other rows name the pull request",
  );
  assert.throws(
    () => legacyScan({ ...legacyRow, repo: 42 }),
    (err: unknown) => err instanceof Error && err.message === "other rows name the pull request",
  );
  assert.throws(
    () => legacyScan(legacyRow, { ...subject, aliases: new Map() }),
    (err: unknown) => err instanceof Error && err.message === "other rows name the pull request",
  );

  const identityRow = { ...legacyRow, ref_identity: identity };
  const scan = scanItem(new Map(), [{ row: identityRow }], false, subject);
  assert.equal(scan.rounds.length, 1);
  assert.equal(scan.round, false);
  assert.equal(scan.other, false);

  assert.throws(
    () => scanItem(new Map(), [{ row: identityRow }], false, { ...subject, aliases: new Map() }),
    (err: unknown) => err instanceof Error && err.message === "other rows name the pull request",
  );
});

void test("repoAliases resolves multi-hop aliases transitively", () => {
  const assets = parseYaml(
    "preferences:\n  ledger:\n    repo_aliases:\n      legacy: old-app\n      old-app: new-app\n",
  ) as YamlMap;
  const aliases = repoAliases(assets);
  assert.equal(aliases.get("legacy"), "new-app");
  assert.equal(aliases.get("old-app"), "new-app");
});
