import assert from "node:assert/strict";
import { test } from "node:test";

import { parseYaml, type YamlMap } from "../../core/yaml.ts";
import { repoAliases, validRepoName } from "./identity.ts";

void test("Repo-name accepts Unicode word characters but never path separators or combining marks", () => {
  for (const name of ["équipe.一-²", "𐐀_9", "Ⅻ"]) assert.equal(validRepoName(name), true);
  for (const name of ["", ".", "..", "a/b", "a\n", "e\u0301", "🚀"])
    assert.equal(validRepoName(name), false);
});

void test("aliases entering a cycle use the lowest Unicode code point", () => {
  const repo_aliases = { old: "a𐐀", a𐐀: "aＡ", aＡ: "a𐐀" };
  const aliases = repoAliases(
    parseYaml(JSON.stringify({ preferences: { ledger: { repo_aliases } } })) as YamlMap,
  );
  assert.deepEqual(Object.fromEntries(aliases), { old: "aＡ", a𐐀: "aＡ", aＡ: "aＡ" });
});
