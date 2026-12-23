import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";

import { handoffText } from "../commands/plans/handoff-text.ts";
import { pythonRegex } from "../parity/regex.ts";
import { casefold } from "../plan-catalog/states.ts";
import { interpreted, opaqueText, printable, utf8Io } from "./text.ts";

const scripts = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts");
function oracle(source: string, input: unknown): unknown {
  const done = spawnSync("python3", ["-I", "-c", source, scripts], {
    input: JSON.stringify(input),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(done.status, 0, done.stderr);
  return JSON.parse(done.stdout);
}

const accepts = (check: () => unknown): boolean => {
  try {
    check();
    return true;
  } catch {
    return false;
  }
};

const beyondAscii = Array.from({ length: 0x10000 - 0x80 }, (_, at) => at + 0x80)
  .filter((code) => code < 0xd800 || code > 0xdfff)
  .map((code) => String.fromCodePoint(code));

void test("every admitted code point reads the same in Python", () => {
  const opaque = beyondAscii.filter((c) => accepts(() => opaqueText(Buffer.from(c), "x")));
  const names = beyondAscii.filter((c) => accepts(() => interpreted(c)));
  // A code point the host's Python does not know fails too: it would not print it.
  const python = oracle(
    `import json,re,sys,unicodedata as u
chars=json.load(sys.stdin)
print(json.dumps({c:[c.isprintable(),c.isspace(),c.isdigit(),bool(re.match(r"\\w",c)),c.casefold()]
 for c in chars}))`,
    opaque,
  ) as Record<string, [boolean, boolean, boolean, boolean, string]>;
  const word = pythonRegex(String.raw`[\p{L}\p{N}_]`);
  for (const [char, [shown, space, digit, inWord]] of Object.entries(python))
    assert.deepEqual(
      [shown, space, digit, inWord],
      [true, false, false, word.test(char)],
      `U+${char.charCodeAt(0).toString(16)}`,
    );
  assert.ok(Object.keys(python).length > 30_000);
  for (const char of names) assert.equal(casefold(char), python[char]?.[4]);
  for (const char of names) assert.equal(char.toLowerCase(), python[char]?.[4]);
});

void test("text outside the admitted sets defers", () => {
  for (const text of [
    "a\u00a0b",
    "e\u0301",
    "\u0663",
    "\u{1f600}",
    "\ufeffx",
    "\u2028",
    "\u212a",
    "\u0085",
    "\ua7ce",
    "\u20c1",
  ])
    assert.equal(
      accepts(() => opaqueText(Buffer.from(text), "x")),
      false,
      JSON.stringify(text),
    );
  assert.equal(
    accepts(() => opaqueText(Buffer.from([0xff]), "x")),
    false,
  );
  for (const text of ["straße", "a×b", "a—b", "Ω"])
    assert.equal(
      accepts(() => interpreted(text)),
      false,
      text,
    );
  assert.equal(printable("año\n", { LANG: "es_CO.UTF-8" }), "año\n");
  for (const env of [{ LANG: "es_CO.ISO-8859-1" }, { PYTHONUTF8: "0" }])
    assert.equal(
      accepts(() => printable("año\n", env)),
      false,
    );
});

void test("only UTF-8 output encodings are answered", () => {
  for (const PYTHONIOENCODING of ["", "utf-8", "UTF8", ":replace", "utf-8:strict"])
    assert.ok(accepts(() => utf8Io({ PYTHONIOENCODING })));
  for (const env of [
    { PYTHONIOENCODING: "utf-16" },
    { PYTHONIOENCODING: "latin-1" },
    { PYTHONUTF8: "2" },
  ])
    assert.equal(
      accepts(() => utf8Io(env)),
      false,
    );
});

void test("handoff redaction keeps admitted text as Python does", () => {
  const lines = [
    "Afilar la “podadera” → ya — señal",
    "token: añejo",
    "contraseña password señal1 fin",
    "Bearer señalizado y https://usuarió@example.test/x",
    "é".repeat(200),
  ];
  const python = oracle(
    `import json,sys
sys.path.insert(0,sys.argv[1])
import orch,orch_item_handoff as h
print(json.dumps([h._handoff_text(orch,l) for l in json.load(sys.stdin)]))`,
    lines,
  );
  assert.deepEqual(
    lines.map((line) => handoffText(line)),
    python,
  );
});
