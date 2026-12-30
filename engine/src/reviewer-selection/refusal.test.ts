import assert from "node:assert/strict";
import test from "node:test";

import { direct, held } from "../commands/review/report-text.ts";
import { takeHandlerError } from "../commands/shared/handler-error.ts";
import { guarded } from "../commands/shared/result.ts";
import { parseYaml, type YamlMap } from "../core/yaml.ts";
import { harnessAliases, viewed } from "./entry.ts";
void test("only looking up an unscoped ambiguous alias refuses and drops all held effects", () => {
  const assets = parseYaml(
    "providers: [{id: a, aliases: {one: [x]}}, {id: b, aliases: {two: [x]}}]",
  ) as YamlMap;
  const view = viewed(harnessAliases(assets, {}), []);
  assert.equal(view.poolId("a"), "a");
  const effects: string[] = [];
  const result = guarded(() =>
    held(
      direct((line) => effects.push(line)),
      (out) => {
        out.print("buffered");
        out.write(() => effects.push("written"));
        view.shared("X:model");
        return { status: "handled", exitCode: 0, stdout: "", stderr: "" };
      },
    ),
  );
  assert.deepEqual(effects, []);
  assert.equal(takeHandlerError(), undefined);
  assert.deepEqual(result, {
    status: "handled",
    exitCode: 1,
    stdout: "",
    stderr:
      "error: reviewer selection: unscoped provider alias\naction: pass --harness with the provider alias's scope\n",
  });
});
