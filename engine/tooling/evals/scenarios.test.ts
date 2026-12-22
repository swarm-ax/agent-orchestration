import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { loadScenarios } from "./scenarios.ts";

await test("the corpus holds 19 held-out and some development scenarios with unique ids", () => {
  const all = loadScenarios();
  assert.equal(all.filter((item) => item.split === "held-out").length, 19);
  assert.ok(all.some((item) => item.split === "dev"));
  assert.equal(new Set(all.map((item) => item.id)).size, all.length);
});

const mentions = (text: string) => (error: unknown) =>
  error instanceof Error && error.message.includes(text);

await test("a malformed or duplicated corpus is refused with the offending scenario", () => {
  const write = (value: unknown): string => {
    const path = join(mkdtempSync(join(tmpdir(), "evals-")), "scenarios.json");
    writeFileSync(path, JSON.stringify(value));
    return path;
  };
  const good = {
    id: "a",
    split: "dev",
    prompt: "p",
    ran: [{ command: "select" }],
    max_calls: 3,
  };
  assert.throws(() => loadScenarios(write({})), mentions("must hold an array"));
  assert.throws(
    () => loadScenarios(write([{ ...good, split: "other" }])),
    mentions("scenario a: split"),
  );
  assert.throws(() => loadScenarios(write([{ ...good, ran: [] }])), mentions("scenario a: ran"));
  assert.throws(
    () => loadScenarios(write([{ ...good, max_calls: 0 }])),
    mentions("scenario a: max_calls"),
  );
  assert.throws(
    () => loadScenarios(write([{ ...good, never: "bad" }])),
    mentions("never must be an array"),
  );
  assert.throws(
    () => loadScenarios(write([{ ...good, state: "bad" }])),
    mentions("state must be an array"),
  );
  assert.throws(
    () => loadScenarios(write([{ ...good, state: [{}] }])),
    mentions("state entries need a file"),
  );
  assert.throws(() => loadScenarios(write([good, good])), mentions("unique"));
  assert.equal(loadScenarios(write([good])).length, 1);
});

await test("a flag without dashes and an unreachable call budget are refused", () => {
  const write = (patch: object) => {
    const [first] = loadScenarios();
    const dir = mkdtempSync(join(tmpdir(), "scenarios-"));
    const path = join(dir, "scenarios.json");
    writeFileSync(path, JSON.stringify([{ ...first, ...patch }]));
    return path;
  };
  const ran = [{ command: "board" }, { command: "board" }];
  assert.throws(() => loadScenarios(write({ ran: [{ command: "board", flags: ["typo"] }] })));
  assert.throws(() => loadScenarios(write({ ran, max_calls: 1 })), /required steps/u);
  assert.throws(() => loadScenarios(write({ any: [] })), /any needs/u);
  assert.throws(() => loadScenarios(write({ ran: [{ command: "board", flags: ["--=x"] }] })));
  for (const flag of ["--a b", "--a\tb", "--a\nb", "---", "--"])
    assert.throws(() => loadScenarios(write({ ran: [{ command: "board", flags: [flag] }] })));
  assert.throws(() => loadScenarios(write({ ran: [{ command: "board", args_any: [] }] })));
  const spaced = write({ ran: [{ command: "board", flags: ["--last=a b"] }], max_calls: 2 });
  assert.equal(loadScenarios(spaced).length, 1);
  assert.ok(loadScenarios(write({ ran, max_calls: 2 })).length === 1);
});
