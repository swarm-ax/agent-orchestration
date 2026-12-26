import assert from "node:assert/strict";
import { test } from "node:test";

import { comparableFile } from "./host-shape/tree.ts";

void test("only this run's own top-level clock in a private worktree summary is masked", () => {
  const id = "a".repeat(64);
  const name = ".worktrees-" + id + ".json";
  const content =
    'file 600 {"repo":"' + id + '","at":123.456,"min_idle_hours":24,"count":0,"eligible":[]}\n';
  const ran = { start: 123000, exactStart: 123400, end: 124000, input: "" };
  assert.equal(comparableFile(name, content, ran), content.replace("123.456", "<time>"));
  for (const file of ["other.json", "x" + name, name + "x", name.replace("a", "b")])
    assert.equal(comparableFile(file, content, ran), content);
  for (const field of [
    '"other":123.456',
    '"at":"123.456"',
    '"at":124.01',
    '"at":123.399',
    '"nested":{"at":123.456}',
    '"at":null',
    "",
  ]) {
    const text = content.replace('"at":123.456', field);
    assert.equal(comparableFile(name, text, ran), text);
  }
  assert.equal(
    comparableFile(name, content, {
      ...ran,
      previous: { [name]: content.replace("123.456", "1.23456e2") },
    }),
    content,
  );
  // F16: pre-existing timestamps at any path or input, under any numeric spelling, stay unmasked.
  for (const spelling of ["1.23456e2", "123.4560", "123456e-3", "+123.456", "1.23456E+02"]) {
    assert.equal(
      comparableFile(name, content, {
        ...ran,
        previous: { "old.json": `file 600 {"at": ${spelling}}\n` },
      }),
      content,
    );
    assert.equal(
      comparableFile(name, content, { ...ran, input: `file 600 {"at": ${spelling}}\n` }),
      content,
    );
  }
  // Exact replay window boundaries (inclusive at exactStart and end, unmasked outside or without exactStart).
  for (const [at, masked] of [
    ["123.4", true],
    ["124", true],
    ["123.399", false],
    ["124.001", false],
  ] as const) {
    const sample = content.replace("123.456", at);
    assert.equal(
      comparableFile(name, sample, ran),
      masked ? content.replace("123.456", "<time>") : sample,
    );
  }
  assert.equal(comparableFile(name, content, { start: 123000, end: 124000, input: "" }), content);
});
