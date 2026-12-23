// Importing the forge adapter changes nothing in the process. The ESM facade of `node:process` reads
// every getter of `process`, `stdin` too, which leaves a piped stdin non-blocking for every later
// reader of fd 0 (#861); no module the entry imports may load it. Linux's fdinfo shows the flag.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const PROBE = String.raw`
import { readFileSync } from "node:fs";
const flags = () => /flags:\s*([0-7]+)/.exec(readFileSync("/proc/self/fdinfo/0", "utf8"))[1];
const nonblocking = () => (parseInt(flags(), 8) & 0o4000) !== 0;
const before = nonblocking();
await import(process.argv[1]);
console.log(JSON.stringify([before, nonblocking()]));
`;

void test("importing the forge entry leaves a piped stdin blocking", () => {
  const entry = new URL("./entry.ts", import.meta.url).href;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", PROBE, entry], {
    input: "",
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), [false, false]);
});
