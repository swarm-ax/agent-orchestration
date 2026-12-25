// #617 twin replay T1: each normalizing rule hides only its own kind of value; a value just outside
// it, of another shape, or one the call found rather than made, still differs. A 32-digit value is
// no UUID, even in a version 4 UUID's shape. An alias reads as the id it stands for, and an id
// another stands for as none.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { Normalizer, uuids } from "./normalize.ts";

const START = Date.parse("2026-12-24T10:00:00Z");
const WINDOW = { start: START, end: START + 2000 };
const at = (ms: number): string => new Date(ms).toISOString();
const NONE: ReadonlySet<string> = new Set();

void test("timestamps inside the call's window, with one second of slack, keep their shape", () => {
  const text = new Normalizer(WINDOW, NONE).text;
  assert.equal(text(`"ts": "${at(START + 500)}"`), `"ts": "<now:iso3Z>"`);
  assert.equal(text(at(START - 1000)), "<now:iso3Z>");
  assert.equal(text(at(START + 3000)), "<now:iso3Z>");
  assert.equal(text("2026-12-24T10:00:01.123456+00:00"), "<now:iso6+00:00>");
  assert.equal(text("2026-12-24T15:00:01+05:00"), "<now:iso0+05:00>");
  assert.equal(text("2026-12-24T10:00:01Z"), "<now:iso0Z>");
  assert.equal(text(at(START - 1001)), at(START - 1001));
  assert.equal(text(at(START + 3001)), at(START + 3001));
  assert.equal(text("2026-12-23T10:00:01Z"), "2026-12-23T10:00:01Z");
  assert.equal(text(`x${at(START + 500)}`), `x${at(START + 500)}`, "a time inside a word");
  assert.equal(text("2026-12-24T10:00:01+01:00"), "2026-12-24T10:00:01+01:00");
});

void test("a time without a zone counts as local or as UTC time", () => {
  const zone = process.env.TZ;
  process.env.TZ = "America/Caracas";
  try {
    const text = new Normalizer(WINDOW, NONE).text;
    assert.equal(text("2026-12-24T10:00:01"), "<now:iso0>", "UTC");
    assert.equal(text("2026-12-24T06:00:01.5"), "<now:iso1>", "local, four hours behind");
    assert.equal(text("2026-12-24T08:00:01"), "2026-12-24T08:00:01");
  } finally {
    if (zone === undefined) Reflect.deleteProperty(process.env, "TZ");
    else process.env.TZ = zone;
  }
});

void test("epoch seconds and milliseconds inside the window keep their unit and precision", () => {
  const text = new Normalizer(WINDOW, NONE).text;
  const seconds = START / 1000;
  assert.equal(text(`"mtime": ${seconds + 1}.25`), `"mtime": <now:s2>`);
  assert.equal(text(String(seconds)), "<now:s0>");
  assert.equal(text(String(START + 1500)), "<now:ms0>");
  assert.equal(text(`${START + 1500}.25`), "<now:ms2>");
  assert.equal(text(String(seconds - 2)), String(seconds - 2));
  assert.equal(text(String(START + 3001)), String(START + 3001));
  assert.equal(text(`${seconds}5`), `${seconds}5`, "an eleven-digit number");
  assert.equal(text(`${START}0`), `${START}0`, "a fourteen-digit number");
  assert.equal(text(`id${seconds}`), `id${seconds}`, "digits inside a word");
});

void test("without a window, as when the form takes --now, no time is touched", () => {
  const text = new Normalizer(null, NONE).text;
  assert.equal(text(at(START + 500)), at(START + 500));
  assert.equal(text(String(START / 1000)), String(START / 1000));
});

void test("UUIDs the call made become <id#k> in the order a side first shows them", () => {
  const one = new Normalizer(null, NONE);
  const u = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const v = "7C9E6679-7425-40DE-944B-E07FC1F90AE7";
  assert.equal(one.text(`${u} ${v} ${u}`), "<id#1> <id#2> <id#1>");
  assert.equal(one.text(v.toLowerCase()), "<id#2>", "the case of a UUID does not make it new");
  const other = new Normalizer(null, NONE);
  assert.equal(other.text(`${v} ${u}`), "<id#1> <id#2>");
  assert.deepEqual(
    [...other.made],
    [
      [v.toLowerCase(), "<id#1>"],
      [u, "<id#2>"],
    ],
  );
  assert.equal(other.text("0f8fad5bd9cb469fa16570867728950e"), "0f8fad5bd9cb469fa16570867728950e");
  assert.equal(
    other.text("0f8fad5b-d9cb-469f-a165-70867728950"),
    "0f8fad5b-d9cb-469f-a165-70867728950",
  );
  assert.equal(other.text(`a${u}`), `a${u}`, "one hex digit before");
  const longer = "0f8fad5b-d9cb-469f-a165-70867728950e1";
  assert.equal(other.text(longer), longer, "one more hex digit");
});

void test("a 32-digit value is no UUID, even in a version 4 UUID's shape", () => {
  // Truncated SHA-256 digests, as a file's stem may hold one; 1 in 64 takes that shape.
  const digests = Array.from({ length: 200 }, (_, n) =>
    createHash("sha256").update(String(n)).digest("hex").slice(0, 32),
  );
  const shaped = digests.filter((digest) => /^[\da-f]{12}4[\da-f]{3}[89ab]/u.test(digest));
  assert.ok(shaped.length >= 2, "some take the shape");
  const text = new Normalizer(null, NONE).text;
  for (const digest of digests)
    assert.equal(text(`/state/${digest}.json`), `/state/${digest}.json`, digest);
  assert.deepEqual(uuids(shaped.join(" ")), []);
});

void test("an id with an alias reads as the one it stands for, and one another stands for as none", () => {
  const [ours, theirs] = [
    "0f8fad5b-d9cb-469f-a165-70867728950e",
    "7c9e6679-7425-40de-944b-e07fc1f90ae7",
  ];
  const aliases = new Map([[theirs, ours]]);
  const found = new Normalizer(null, new Set([ours]), aliases);
  assert.equal(found.text(`${theirs} ${theirs.toUpperCase()}`), `${ours} ${ours.toUpperCase()}`);
  const mixed = `${theirs.slice(0, 8).toUpperCase()}${theirs.slice(8)}`;
  assert.equal(found.text(mixed), "<id#1>", "an id in mixed case is itself");
  assert.equal(found.text(ours), "<foreign id>", "an id only Python's copy holds");
  const made = new Normalizer(null, NONE, aliases);
  assert.equal(made.text(`${theirs} ${theirs}`), "<id#1> <id#1>");
  assert.deepEqual([...made.made], [[ours, "<id#1>"]]);
});

void test("a UUID the call found keeps its value, in its own case", () => {
  const u = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const v = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
  assert.deepEqual(uuids(`--run ${u.toUpperCase()} ${v}, ${u}`), [u, v, u]);
  const text = new Normalizer(null, new Set([u])).text;
  assert.equal(text(`a=${u} b=${v} c=${u.toUpperCase()}`), `a=${u} b=<id#1> c=${u.toUpperCase()}`);
});

void test("only a JSON pid integer becomes <pid>", () => {
  const text = new Normalizer(null, NONE).text;
  assert.equal(text(`{"pid": 4242, "n": 1}`), `{"pid": <pid>, "n": 1}`);
  assert.equal(text(`{"pid":7}`), `{"pid":<pid>}`);
  assert.equal(text(`{"pid" : 7}`), `{"pid" : <pid>}`);
  assert.equal(text(`{"pids": [1], "spid": 2, "ppid": 3}`), `{"pids": [1], "spid": 2, "ppid": 3}`);
  assert.equal(text(`{"pid": "4242"}`), `{"pid": "4242"}`);
  assert.equal(text("pid 4242"), "pid 4242");
  assert.equal(text(`{"pid": 0}`), `{"pid": <pid>}`);
  for (const other of ["007", "-1", "1.5", "12.5", "1e3", "1E3"])
    assert.equal(text(`{"pid": ${other}}`), `{"pid": ${other}}`, "no JSON integer");
  const timed = new Normalizer(WINDOW, NONE).text;
  assert.equal(timed(`{"pid": ${START + 500}}`), `{"pid": <now:ms0>}`, "a time is read first");
});
