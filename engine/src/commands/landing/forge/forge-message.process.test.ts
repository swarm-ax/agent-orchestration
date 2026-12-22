// An adapter that fails with megabytes of output (#1588 review F1, cases.md Q5). Python keeps the
// first 400 characters of the redacted message; the port shows the same text and class inside a
// 128 MiB heap, and `_forge_message` agrees with Python wherever it stops reading early.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

import fc from "fast-check";

import { Defer } from "../../review/report-text.ts";
import { forgeMessage, redactSecretValues, secretCut } from "./entry.ts";
import type { Cut } from "./entry.ts";
import { generator } from "./gh-harness.process.test.ts";
import type { Gen } from "./gh-harness.process.test.ts";

const root = resolve(import.meta.dirname, "../../../../..");
const PYTHON = String.raw`
import json, sys, types
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
landing = orch._sibling_module("orch_landing")
base = orch._sibling_module("orch_landing_base")
spec = json.load(sys.stdin)
redact = orch._ledger.redact_secret_values
shown = [landing._forge_message(text, redact=redact) for text in spec["messages"]]
runs = []
for adapter, operation, recover in spec["runs"]:
    try:
        base.run_executable_adapter(orch, types.SimpleNamespace(adapter=adapter), operation,
                                    {"operation": operation}, {"head": "h"}, recover_queue=recover)
        runs.append(["ok"])
    except Exception as exc:
        runs.append([type(exc).__name__, str(exc)])
print(json.dumps([shown, runs]))
`;
const href = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
// The port in a fresh node with a 128 MiB heap, running the adapter as Python does.
const CHILD = `
import { spawnExec } from ${href("../../../core/entry.ts")};
import { runExecutableAdapter } from ${href("./entry.ts")};
const [adapter, operation, recover] = process.argv.slice(1);
const ctx = { exec: spawnExec, clock: { monotonic: () => 0 }, probe: () => "runs",
  plain: () => true, cwd: "/", env: { PATH: process.env.PATH ?? "" } };
try {
  runExecutableAdapter(ctx, adapter, operation, new Map([["operation", operation]]),
    new Map([["head", "h"]]), { recoverQueue: recover === "true" });
  console.log(JSON.stringify(["ok"]));
} catch (error) {
  const name = error.constructor.name;
  console.log(JSON.stringify([name.startsWith("Py") ? name.slice(2) : name, error.message]));
}`;

const MiB = 2 ** 20;
const LINE = "noise line 0123456789 abcdefghij\n";
const big = (line: string) => line.repeat(Math.ceil((5 * MiB) / line.length));
const BIG = big(LINE);
const utf8 = (text: string) => new TextEncoder().encode(text);
// Each adapter writes `out` and `err`, exits with `status`, and runs for these operations.
const VARIANTS: Record<
  string,
  { out?: Uint8Array; err: Uint8Array; status?: number; ops: string[] }
> = {
  counter: { err: utf8(`build failed token=AAA ${BIG}`), ops: ["merge", "queue", "recover"] },
  stdout: { out: utf8(BIG), err: utf8("build failed token=AAA\n"), ops: ["merge", "read"] },
  nomarker: { err: utf8(BIG), ops: ["merge", "queue"] },
  markerend: { err: utf8(`${BIG}token=AAA\n`), ops: ["merge"] },
  spaces: { err: utf8(`${" \n".repeat(2.5 * MiB)}boom token=AAA\n`), ops: ["merge"] },
  longvalue: { err: utf8(`token=${"A".repeat(5 * MiB)} after\n`), ops: ["merge"] },
  // The 400th character is the last of a run of three-byte characters.
  multibyte: { err: utf8(`${"\u2014".repeat(399)}x\u2014 ${BIG}`), ops: ["merge"] },
  escapes: { err: utf8(big("\x1b[31mred\x1b[0m \x01")), ops: ["merge"] },
  // Python decodes the whole stream before it reads any of it.
  badutf8: {
    err: Buffer.concat([utf8(`token=AAA ${BIG}`), Buffer.from([0xe2, 0x80])]),
    ops: ["merge"],
  },
  unsafe: { err: utf8(big("token=a ")), ops: ["merge"] },
  readout: { out: utf8(BIG), err: utf8(""), status: 0, ops: ["read", "status"] },
};

const scratch = mkdtempSync(join(realpathSync.native(tmpdir()), "forge-message-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** Writes each variant's adapter: a script that prints its files and exits with its status. */
function adapters(): [string, string, boolean][] {
  const runs: [string, string, boolean][] = [];
  for (const [name, { out = new Uint8Array(), err, status = 1, ops }] of Object.entries(VARIANTS)) {
    const path = join(scratch, name);
    writeFileSync(`${path}.out`, out);
    writeFileSync(`${path}.err`, err);
    const script = `#!/bin/sh\ncat "$0.out" && cat "$0.err" >&2\nexit ${String(status)}\n`;
    writeFileSync(path, script, { mode: 0o755 });
    for (const op of ops) runs.push([path, op === "recover" ? "queue" : op, op === "recover"]);
  }
  return runs;
}

/** Python's `_forge_message` texts and adapter outcomes for `spec`. */
function python(spec: { messages: string[]; runs: [string, string, boolean][] }): unknown[][] {
  const result = spawnSync("python3", ["-c", PYTHON], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", AO_NO_DAEMON: "1", PYTHONIOENCODING: "utf-8" },
    input: JSON.stringify(spec),
    maxBuffer: 64 * MiB,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as unknown[][];
}

void test("an adapter failing with megabytes of output shows Python's text in a 128 MiB heap", () => {
  const runs = adapters();
  const [, expected = []] = python({ messages: [], runs });
  for (const [index, [adapter, operation, recover]] of runs.entries()) {
    const child = spawnSync(
      process.execPath,
      [
        "--max-old-space-size=128",
        "--input-type=module",
        "-e",
        CHILD,
        adapter,
        operation,
        String(recover),
      ],
      { encoding: "utf8", maxBuffer: 16 * MiB },
    );
    const label = `${adapter} ${operation}${recover ? " recover" : ""}`;
    assert.equal(child.status, 0, `${label}: ${child.stderr.slice(0, 2000)}`);
    assert.deepEqual(JSON.parse(child.stdout), expected[index], label);
  }
});

// Pieces of the text after the 400 characters: keys before `:` or `=`, a `:` or `=` before a
// value, bearer words, quoted values with spaces and escapes, URLs, escapes and unprintables.
const PIECES = [
  "token",
  "Token",
  "bearer",
  "basic",
  "pass",
  "=",
  ":",
  '"',
  "'",
  "\\",
  " ",
  "  ",
  "\n",
  "\t",
  "\x01",
  "\x1b[1m",
  "\x1b[",
  "x",
  "abc",
  "a.b",
  "://u:",
  "@",
  "/",
  "@h/",
  "ghp_",
  "sk-",
  "ABCDEFGHIJ",
  "\u2014",
];
// A last word before the space where the message may stop, and the word after it.
const ENDS = [
  'token"',
  "token:",
  'token"=',
  "token =",
  'token="ab\\',
  '://u:token="abc',
  "Token=",
  "x",
];
const NEXTS = ["=v", ":v", "v", '"v', 'v"@h/', "bearer", "\\v"];

/** Words, `PIECES` and secret values, often after a head whose last word ends the 400 characters
 * the redaction shows. */
function message(gen: Gen): string {
  let text = "";
  if (gen.next() < 0.5) {
    const end = gen.pick(ENDS);
    const lead = 399 - redactSecretValues(end).length - gen.pick([0, 0, 0, 1, 2, -1]);
    text = `${"x".repeat(lead)} ${end} ${gen.pick(NEXTS)} `;
  }
  const length = text.length + gen.pick([0, 450, 900, 2600, 9000]);
  while (text.length < length) {
    const roll = gen.next();
    const secret = roll < 0.99 ? 900 : 6000;
    if (roll < 0.45)
      text += gen.pick(["w ", "word ", "x".repeat(1 + Math.floor(gen.next() * 40)) + " "]);
    else if (roll < 0.9) for (let n = 1 + gen.next() * 6; n > 0; n--) text += gen.pick(PIECES);
    else text += `token=${"A".repeat(Math.floor(gen.next() * secret))} `;
  }
  return text;
}

/** `forgeMessage` with the secret redaction; a defer shows as null, as Python's text never is. */
function shown(text: string, cut: Cut = secretCut): string | null {
  try {
    return forgeMessage(text, redactSecretValues, cut);
  } catch (error) {
    if (error instanceof Defer) return null;
    throw error;
  }
}

void test("_forge_message stops early only where Python's 400 characters are final", () => {
  const seeds = fc.sample(fc.integer(), { numRuns: 3200, seed: 617_88 });
  const messages = seeds.map((seed) => message(generator(seed)));
  // The same texts and a character Python's tables decide at the end, which a stop never reads.
  const tailed = messages.map((text) => `${text} caf\u00e9`);
  const [expected = []] = python({ messages: [...messages, ...tailed], runs: [] });
  // A cut that allows every space: the corpus must hold spaces where that changes the text.
  const careless: Cut = () => true;
  let [deferred, caught, unread] = [0, 0, 0];
  for (const [index, text] of messages.entries()) {
    const local = shown(text);
    if (local === null) {
      deferred++;
      continue;
    }
    assert.equal(local, expected[index], JSON.stringify(text));
    if (shown(text, careless) !== local) caught++;
    const stopped = shown(tailed[index] ?? "");
    if (stopped === null) continue;
    assert.equal(stopped, expected[messages.length + index], JSON.stringify(text));
    unread++;
  }
  assert.ok(deferred < messages.length * 0.05, `deferred ${String(deferred)}`);
  assert.ok(caught >= 30, `cuts a careless hook gets wrong: ${String(caught)}`);
  assert.ok(unread >= messages.length / 3, `stops before the end: ${String(unread)}`);
});
