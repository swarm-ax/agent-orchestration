// The one-line texts forge and adapter failures show (cases.md Q5-Q8): `_single_line`,
// `_forge_message`, `_command_error`, and the guards that defer to Python's Unicode tables.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Defer } from "../../review/report-text.ts";
import {
  CalledProcessError,
  commandError,
  DupKeyError,
  forgeMessage,
  isPrintableText,
  JsonDecodeError,
  PendingRequiredChecks,
  PyFloat,
  PyKeyError,
  PyOSError,
  PyUnicodeError,
  PyValueError,
  redactSecretValues,
  regexSafe,
  secretCut,
  singleLine,
  TimeoutExpired,
} from "./entry.ts";

void test("_single_line keeps one line, without its newline and right spaces", () => {
  const rows: [unknown, string | null][] = [
    ["abc\n", "abc"],
    ["abc\r\n", "abc"],
    ["abc \t\n", "abc"],
    [" lead", " lead"],
    [" \t", ""],
    ["abc\n\n", null],
    ["a\nb", null],
    ["x\r", null],
    ["a\u2028b", null],
    ["a\x85", null],
    ["a\x1cb", null],
    ["a\vb", null],
    ["", null],
    ["\n", null],
    [null, null],
    [5, null],
  ];
  for (const [raw, line] of rows) assert.equal(singleLine(raw), line, JSON.stringify(raw));
});

void test("_forge_message drops escapes, blanks unprintables, collapses spaces, keeps 400", () => {
  const rows: [string | null, string][] = [
    ["\x1b[31mred\x1b[0m  text", "red text"],
    ["\x1b[1;31mred\x1b[?25l \x1b[2~text", "red text"],
    ["a\x00b\x7fc", "a b c"],
    ["tab\tsep\r\nline", "tab sep line"],
    [
      "dash \u2014 quote \u2019 \u2018 \u02bc \u2032",
      "dash \u2014 quote \u2019 \u2018 \u02bc \u2032",
    ],
    ["\u2028\xa0\ufeff\x85 spaced \u3000", "spaced"],
    ["", ""],
    [null, ""],
  ];
  for (const [message, shown] of rows) assert.equal(forgeMessage(message), shown);
  assert.equal(forgeMessage("x".repeat(450)), "x".repeat(400));
  // The hook sees the collapsed text, and the 400 limit applies after it.
  const redact = (text: string) => text.replaceAll("hunter2", "<redacted>");
  assert.equal(forgeMessage("token  hunter2\n", redact), "token <redacted>");
  assert.equal(forgeMessage(`${"x".repeat(395)} hunter2`, redact).length, 400);
  assert.throws(() => forgeMessage("caf\u00e9"), Defer);
});

void test("_forge_message stops early only where no secret runs across the space", () => {
  const x = (count: number) => "x".repeat(count);
  const lead = `token=${"A".repeat(20)}`;
  // Python's texts, where stopping before the space would show 400 different characters.
  const rows: [string, string][] = [
    [`${x(393)} token" =abc def`, `${x(393)} token=`],
    [`${x(393)} token"  =abc def`, `${x(393)} token=`],
    [`${x(393)} token: abc def`, `${x(393)} token=`],
    [`${x(392)} token"= abc def`, `${x(392)} token=<`],
    [`${lead} ${x(365)} token="ab\\ cd" tail`, `token=<redacted> ${x(365)} token=<redacted> tail`],
    [
      `${lead} ${x(361)} ://u:token="abc def"@h/ tail`,
      `token=<redacted> ${x(361)} ://u:<redacted>@h/ tail`,
    ],
  ];
  for (const [message, shown] of rows)
    assert.equal(
      forgeMessage(message, redactSecretValues, secretCut),
      shown.slice(0, 400),
      message,
    );
  // Text past the 400 characters is never read, so its characters cannot defer.
  for (const message of [`${"w ".repeat(300)}caf\u00e9`, `${x(400)} caf\u00e9`]) {
    assert.equal(forgeMessage(message), message.slice(0, 400));
    assert.equal(forgeMessage(message, redactSecretValues, secretCut), message.slice(0, 400));
  }
  // The redacted head is checked from the 400th character, and at doubling lengths past 4096.
  const redacted: [string, string][] = [
    [`token=a ${x(391)} caf\u00e9`, `token=<redacted> ${x(383)}`],
    [
      `token=${"A".repeat(5000)} ${"w ".repeat(2600)}caf\u00e9`,
      `token=<redacted> ${"w ".repeat(192)}`,
    ],
  ];
  for (const [message, shown] of redacted)
    assert.equal(forgeMessage(message, redactSecretValues, secretCut), shown.slice(0, 400));
  // A hook without a cut, or with the redaction's cut left out, sees the whole text.
  assert.equal(
    forgeMessage(`${x(398)} a b`, (text) => text.replaceAll("a b", "X")),
    `${x(398)} X`,
  );
});

void test("_command_error names the failure the way Python prints it", () => {
  const rows: [unknown, string][] = [
    [new CalledProcessError(1, "", "gh: Not Found (HTTP 404)\n"), "gh: Not Found (HTTP 404)"],
    [new CalledProcessError(2, "out", ""), "gh exited 2"],
    [new CalledProcessError(2, null, null), "gh exited 2"],
    [new TimeoutExpired(15), "gh timed out after 15 seconds"],
    [new TimeoutExpired(new PyFloat(14.5)), "gh timed out after 14.5 seconds"],
    [new TimeoutExpired(new PyFloat(15)), "gh timed out after 15.0 seconds"],
    [new PyOSError("No such file or directory"), "cannot run gh: No such file or directory"],
    [new PyOSError(null), "cannot run gh: "],
    [new PyValueError("bad  value\n"), "bad value"],
    [
      new PendingRequiredChecks("abc", ["CI"]),
      "wait for required checks on abc, then rerun this command (pending: CI)",
    ],
    [new DupKeyError(), "duplicate key"],
    [new JsonDecodeError("Expecting value: char 0"), "invalid gh response"],
    [new PyUnicodeError("bad bytes"), "invalid gh response"],
    [new PyKeyError("head"), "invalid gh response"],
    [new Error("other"), "invalid gh response"],
  ];
  for (const [exc, shown] of rows) assert.equal(commandError(exc), shown, String(exc));
  assert.equal(commandError(new CalledProcessError(3, "", ""), "adapter"), "adapter exited 3");
  assert.equal(commandError(new Error("x"), "adapter"), "invalid adapter response");
  const redact = (text: string) => text.replaceAll("hunter2", "<redacted>");
  assert.equal(
    commandError(new PyOSError("denied hunter2"), "gh", redact),
    "cannot run gh: denied <redacted>",
  );
});

void test("isprintable and regex guards answer for ASCII and defer on Python's Unicode tables", () => {
  for (const text of ["abc", "", " ~", "\u2019\u2014"])
    assert.equal(isPrintableText(text), true, text);
  for (const text of ["a\x00", "a\x7f", "\u2028", "\u202f", "\xa0", "\xad", "\ufeff", "\u00e9\x00"])
    assert.equal(isPrintableText(text), false, JSON.stringify(text));
  for (const text of ["\u00e9", "\u65e5", "\u{1f600}"])
    assert.throws(() => isPrintableText(text), Defer);
  for (const text of ["abc", "\u2028\xa0\ufeff\x85", "\u2019\u02bc\u2014\u2018\u2032"])
    assert.equal(regexSafe(text), text);
  for (const text of ["\u00e9", "\u0130", "\u0131", "\u017f", "\u212a", "\u{1f600}"])
    assert.throws(() => regexSafe(text), Defer, JSON.stringify(text));
});
