import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { nodeCompositorPorts } from "./entry-p9b.ts";
import { pyJsonLoads } from "./forge/entry.ts";

function scratch(t: TestContext) {
  const dir = fs.mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "landing-live-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "ledger.jsonl");
  const env = { HOME: dir, PATH: process.env.PATH };
  const ports = nodeCompositorPorts({ cwd: dir, env, out: () => undefined });
  return (text: string) => {
    fs.writeFileSync(path, text);
    return ports.withSnapshot(path, (s) => {
      s.ensureLoaded();
      return ports.readReviewEntries(path);
    });
  };
}

void test("landing validates compact live usage in bulk without constructing Python maps", (t) => {
  const read = scratch(t);
  const sample = JSON.stringify({
    event: "usage",
    metrics: { tokens: 27 },
    payload: "x".repeat(768),
  });
  const count = 2048;
  const parse = JSON.parse;
  let parsed = 0;
  t.mock.method(JSON, "parse", (text: string) => {
    if (text === sample) parsed++;
    return parse(text) as unknown;
  });
  const rows = read((sample + "\n").repeat(count) + '{"event":"select"}\n');
  assert.deepEqual(
    rows.map(([pos]) => pos),
    [count],
  );
  assert.equal(parsed, count);
});

void test("the live reader preserves the original deferral for unsafe or malformed usage", (t) => {
  const read = scratch(t);
  for (const tail of [
    '"event":"select"',
    '"metrics":{"a":1,"a":2}',
    '"\\u0065vent":"usage"',
    '"bad":01',
    '"bad":',
  ]) {
    assert.throws(() => read('{"event":"usage",' + tail + "}\n"), {
      message: "malformed ledger row",
    });
  }
  assert.throws(() => read('{"event":"usage","count":9007199254740992}'), {
    message: "JSON integer beyond 2**53",
  });
});

void test("live projection keeps positions, nested mappings, floats and reserved keys", (t) => {
  const read = scratch(t);
  const lines = [
    '{"event":"select","data":[true,{"n":-123,"k":null}],"text":"é"}',
    '{"event":"select","data":{"\\u0000float":2}}',
    '{"event":"select","metrics":[1.25,-0.125,1e-7]}',
    '{"event":"select","cost":1.0,"small":1e-7,"delta":-0}',
    '{"event":"select","data":{"__proto__":"value","constructor":1}}',
    '{"event":"select","data":{"2":2,"1":1}}',
    '{"event":"select","data":' + "[".repeat(65) + "0" + "]".repeat(65) + "}",
  ];
  const separator = '\n{"event":"gate"}\n{"event":"quota-sample"}\n\n';
  assert.deepEqual(
    read(lines.join(separator)),
    lines.map((line, i) => [4 * i, pyJsonLoads(line, true)]),
  );
  assert.throws(
    () => read('{"event":"usage","data":' + "[".repeat(200) + "0" + "]".repeat(200) + "}"),
    {
      message: "JSON nests too deep to decide Python's RecursionError",
    },
  );
});
