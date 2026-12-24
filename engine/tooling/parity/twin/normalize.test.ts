// #617 twin replay T1: each normalizing rule hides only its own kind of value; a value just outside
// it, or of another shape, still differs.
import assert from "node:assert/strict";
import test from "node:test";

import { Normalizer } from "./normalize.ts";

const START = Date.parse("2026-12-24T10:00:00Z");
const WINDOW = { start: START, end: START + 2000 };
const at = (ms: number): string => new Date(ms).toISOString();

void test("timestamps inside the call's window, with one second of slack, become <now>", () => {
  const text = new Normalizer(WINDOW).text;
  assert.equal(text(`"ts": "${at(START + 500)}"`), `"ts": "<now>"`);
  assert.equal(text(at(START - 1000)), "<now>");
  assert.equal(text(at(START + 3000)), "<now>");
  assert.equal(text("2026-12-24T10:00:01.123456+00:00"), "<now>");
  assert.equal(text("2026-12-24T15:00:01+05:00"), "<now>");
  assert.equal(text(at(START - 1001)), at(START - 1001));
  assert.equal(text(at(START + 3001)), at(START + 3001));
  assert.equal(text("2026-12-23T10:00:01Z"), "2026-12-23T10:00:01Z");
  assert.equal(text(`x${at(START + 500)}`), `x${at(START + 500)}`, "a time inside a word");
  assert.equal(text("2026-12-24T10:00:01+01:00"), "2026-12-24T10:00:01+01:00");
});

void test("epoch seconds and milliseconds inside the window become <now>", () => {
  const text = new Normalizer(WINDOW).text;
  const seconds = START / 1000;
  assert.equal(text(`"mtime": ${seconds + 1}.25`), `"mtime": <now>`);
  assert.equal(text(String(seconds)), "<now>");
  assert.equal(text(String(START + 1500)), "<now>");
  assert.equal(text(String(seconds - 2)), String(seconds - 2));
  assert.equal(text(String(START + 3001)), String(START + 3001));
  assert.equal(text(`${seconds}5`), `${seconds}5`, "an eleven-digit number");
  assert.equal(text(`${START}0`), `${START}0`, "a fourteen-digit number");
  assert.equal(text(`id${seconds}`), `id${seconds}`, "digits inside a word");
});

void test("without a window, as when the form takes --now, no time is touched", () => {
  const text = new Normalizer(null).text;
  assert.equal(text(at(START + 500)), at(START + 500));
  assert.equal(text(String(START / 1000)), String(START / 1000));
});

void test("UUIDs become <id#k> in the order a side first shows them", () => {
  const one = new Normalizer(null);
  const u = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const v = "7C9E6679-7425-40DE-944B-E07FC1F90AE7";
  assert.equal(one.text(`${u} ${v} ${u}`), "<id#1> <id#2> <id#1>");
  assert.equal(one.text(v.toLowerCase()), "<id#2>", "the case of a UUID does not make it new");
  const other = new Normalizer(null);
  assert.equal(other.text(`${v} ${u}`), "<id#1> <id#2>");
  assert.equal(other.text("0f8fad5bd9cb469fa16570867728950e"), "0f8fad5bd9cb469fa16570867728950e");
  assert.equal(
    other.text("0f8fad5b-d9cb-469f-a165-70867728950"),
    "0f8fad5b-d9cb-469f-a165-70867728950",
  );
  assert.equal(other.text(`a${u}`), `a${u}`, "one hex digit before");
  const longer = "0f8fad5b-d9cb-469f-a165-70867728950e1";
  assert.equal(other.text(longer), longer, "one more hex digit");
});

void test("only a JSON pid number becomes <pid>", () => {
  const text = new Normalizer(null).text;
  assert.equal(text(`{"pid": 4242, "n": 1}`), `{"pid": <pid>, "n": 1}`);
  assert.equal(text(`{"pid":7}`), `{"pid":<pid>}`);
  assert.equal(text(`{"pid" : 7}`), `{"pid" : <pid>}`);
  assert.equal(text(`{"pids": [1], "spid": 2, "ppid": 3}`), `{"pids": [1], "spid": 2, "ppid": 3}`);
  assert.equal(text(`{"pid": "4242"}`), `{"pid": "4242"}`);
  assert.equal(text("pid 4242"), "pid 4242");
});
