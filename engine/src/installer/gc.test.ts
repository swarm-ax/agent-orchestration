import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test, { type TestContext } from "node:test";

import { collectGarbage } from "./gc.ts";

const NOW = Date.UTC(2020, 0, 31);
const HOUR = 3_600_000;
const ENTRY = `linux-x64-gnu-${"a".repeat(12)}`;

function sandbox(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "installer-gc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function age(path: string, hours: number): void {
  const at = (NOW - hours * HOUR) / 1000;
  utimesSync(path, at, at);
}

function release(cache: string, version: string, hours: number): string {
  const dir = join(cache, version, ENTRY);
  mkdirSync(dir, { recursive: true });
  for (const name of ["orch", "orch.verified"]) {
    writeFileSync(join(dir, name), "x");
    age(join(dir, name), hours);
  }
  age(dir, hours);
  age(join(cache, version), hours);
  return dir;
}

await test("keeps current, the 2 most recent others and everything newer than 24 h", (t) => {
  const cache = sandbox(t);
  release(cache, "1.0.0", 900);
  for (const [version, hours] of [
    ["1.1.0", 800],
    ["1.2.0", 700],
    ["1.3.0", 600],
    ["1.4.0", 500],
  ] as const)
    release(cache, version, hours);
  symlinkSync(`1.0.0/${ENTRY}`, join(cache, "current"));
  writeFileSync(join(cache, "install.lock.sqlite"), "");
  const report = collectGarbage(cache, NOW);
  assert.deepEqual(report.kept.sort(), ["1.0.0", "1.3.0", "1.4.0"]);
  assert.deepEqual(report.removed.sort(), [join(cache, "1.1.0"), join(cache, "1.2.0")]);
  assert.deepEqual(readdirSync(cache).sort(), [
    "1.0.0",
    "1.3.0",
    "1.4.0",
    "current",
    "install.lock.sqlite",
  ]);

  for (const version of ["2.0.0", "2.1.0", "2.2.0", "2.3.0"]) release(cache, version, 23);
  release(cache, "2.4.0", 24);
  collectGarbage(cache, NOW);
  for (const version of ["1.0.0", "2.0.0", "2.1.0", "2.2.0", "2.3.0"])
    assert.ok(existsSync(join(cache, version)), version);
  for (const version of ["1.3.0", "1.4.0", "2.4.0"])
    assert.ok(!existsSync(join(cache, version)), version);
});

await test("a dry run reports what a real run does and changes nothing", (t) => {
  const cache = sandbox(t);
  for (const [version, hours] of [
    ["1.0.0", 900],
    ["1.1.0", 800],
    ["1.2.0", 700],
    ["1.3.0", 600],
  ] as const) {
    const staged = join(release(cache, version, hours), "orch.tmp.stale");
    writeFileSync(staged, "x");
    age(staged, 2);
    age(join(staged, ".."), hours);
  }
  const before = readdirSync(cache, { recursive: true, encoding: "utf8" }).sort();
  const dry = collectGarbage(cache, NOW, true);
  assert.deepEqual(readdirSync(cache, { recursive: true, encoding: "utf8" }).sort(), before);
  assert.deepEqual(dry.kept.sort(), ["1.2.0", "1.3.0"]);
  assert.equal(dry.removed.length, 6);
  const real = collectGarbage(cache, NOW);
  assert.deepEqual({ ...real, kept: real.kept.sort() }, dry);
  assert.deepEqual(readdirSync(cache).sort(), ["1.2.0", "1.3.0"]);
});

await test("purges staged files older than 1 h without renewing the release", (t) => {
  const cache = sandbox(t);
  const old = release(cache, "1.0.0", 900);
  const busy = release(cache, "1.1.0", 800);
  release(cache, "1.2.0", 700);
  for (const [dir, name, hours] of [
    [cache, "orch.tmp.stale", 1.01],
    [cache, "orch.tmp.fresh", 0.99],
    [old, "orch.tmp.stale", 1.01],
    [busy, "orch.tmp.fresh", 0.99],
  ] as const) {
    writeFileSync(join(dir, name), "x");
    age(join(dir, name), hours);
  }
  for (const dir of [old, busy]) age(dir, 900);
  const { removed } = collectGarbage(cache, NOW);
  assert.deepEqual(removed.sort(), [
    join(cache, "1.0.0"),
    join(old, "orch.tmp.stale"),
    join(cache, "orch.tmp.stale"),
  ]);
  assert.ok(existsSync(join(cache, "orch.tmp.fresh")));
  assert.ok(existsSync(join(busy, "orch.tmp.fresh")));
});

await test("never follows links and leaves unexpected entries alone", (t) => {
  const cache = sandbox(t);
  const outside = sandbox(t);
  release(outside, "9.9.9", 900);
  for (const version of ["1.0.0", "1.1.0"]) release(cache, version, 100);
  symlinkSync(join(outside, "9.9.9"), join(cache, "0.0.1"));
  mkdirSync(join(cache, "0.0.2"));
  symlinkSync(join(outside, "9.9.9", ENTRY), join(cache, "0.0.2", ENTRY));
  writeFileSync(join(release(cache, "0.0.3", 900), "notes.txt"), "mine");
  mkdirSync(join(cache, "my-files"));
  writeFileSync(join(cache, "0.0.4"), "a file");
  const report = collectGarbage(cache, NOW);
  assert.deepEqual(report.removed, []);
  assert.deepEqual(report.ignored.sort(), ["0.0.1", "0.0.2", "0.0.3", "0.0.4"]);
  assert.ok(lstatSync(join(cache, "0.0.1")).isSymbolicLink());
  assert.ok(existsSync(join(cache, "my-files")));
  assert.ok(existsSync(join(outside, "9.9.9", ENTRY, "orch")));
});

await test("an ignored release keeps its stale staged files", (t) => {
  const cache = sandbox(t);
  const first = release(cache, "1.0.0", 900);
  const later = join(cache, "1.0.0", ENTRY.replace("x64", "x86"));
  mkdirSync(later);
  writeFileSync(join(later, "notes.txt"), "mine");
  const linked = release(cache, "1.1.0", 900);
  symlinkSync("/nowhere", join(linked, "orch.tmp.link"));
  const old = (NOW - 2 * HOUR) / 1000;
  lutimesSync(join(linked, "orch.tmp.link"), old, old);
  const staged = join(first, "orch.tmp.stale");
  writeFileSync(staged, "x");
  age(staged, 2);
  const report = collectGarbage(cache, NOW);
  assert.deepEqual(report.removed, []);
  assert.deepEqual(report.ignored.sort(), ["1.0.0", "1.1.0"]);
  assert.ok(existsSync(staged));
  assert.ok(lstatSync(join(linked, "orch.tmp.link")).isSymbolicLink());
});

await test("deletes nothing when current is not an installer link", (t) => {
  for (const link of ["/etc", "../elsewhere/x", `1.0.0/${ENTRY}/..`, undefined]) {
    const cache = sandbox(t);
    for (const version of ["1.0.0", "1.1.0", "1.2.0", "1.3.0"]) release(cache, version, 900);
    if (link === undefined) mkdirSync(join(cache, "current"));
    else symlinkSync(link, join(cache, "current"));
    assert.throws(
      () => collectGarbage(cache, NOW),
      (error: Error) => error.message.includes("not a link this installer wrote"),
    );
    assert.equal(readdirSync(cache).length, 5);
  }
});

const SHA = "a".repeat(64);
const pin = (version: string, sha = SHA) => `${version} linux-x64-gnu ${sha}\n`;

/** A skill folder whose `scripts/engine.txt` holds `pins`. */
function skill(root: string, name: string, pins: string): string {
  const folder = join(root, name);
  mkdirSync(join(folder, "scripts"), { recursive: true });
  writeFileSync(join(folder, "scripts", "engine.txt"), pins);
  return folder;
}

/** A release `hours` old whose entry holds one `skill.*` record per text. */
function recorded(cache: string, version: string, hours: number, ...texts: string[]): string {
  const dir = release(cache, version, hours);
  for (const [index, text] of texts.entries()) {
    writeFileSync(join(dir, `skill.record${index}`), text);
    age(join(dir, `skill.record${index}`), hours);
  }
  age(dir, hours);
  return dir;
}

await test("keeps every release a recorded skill folder still pins, however old", (t) => {
  const cache = sandbox(t);
  const root = sandbox(t);
  recorded(cache, "1.0.0", 900, `${skill(root, "one", pin("1.0.0"))}\n`);
  const other = skill(root, "two", `${pin("1.1.0").replace("gnu", "musl")}${pin("1.1.0")}`);
  recorded(cache, "1.1.0", 800, "garbage\n", `${other}\n`);
  recorded(cache, "1.2.0", 700, `${skill(root, "three", pin("1.0.0"))}\n`);
  for (const [version, hours] of [
    ["2.0.0", 600],
    ["2.1.0", 500],
  ] as const)
    release(cache, version, hours);
  const report = collectGarbage(cache, NOW);
  assert.deepEqual(report.kept.sort(), ["1.0.0", "1.1.0", "2.0.0", "2.1.0"]);
  assert.deepEqual(report.removed, [join(cache, "1.2.0")]);
  assert.deepEqual(report.ignored, []);
});

await test("a record protects nothing once its folder is gone, pins another release or is unreadable", (t) => {
  const cache = sandbox(t);
  const root = sandbox(t);
  const pinned = (name: string, version: string) => skill(root, name, pin(version));
  const cases: [string, string[]][] = [
    ["1.0.0", [`${join(root, "missing")}\n`]],
    ["1.1.0", [`${pinned("moved-on", "2.0.0")}\n`]],
    ["1.2.0", [`${skill(root, "other-sha", pin("1.2.0", "b".repeat(64)))}\n`]],
    ["1.3.0", [`${skill(root, "other-target", pin("1.3.0").replace("gnu", "musl"))}\n`]],
    ["1.4.0", [`${relative(process.cwd(), pinned("relative", "1.4.0"))}\n`]],
    ["1.8.0", [`${skill(root, "huge-pins", pin("1.8.0") + "\n".repeat(1 << 20))}\n`]],
    [
      "1.9.0",
      [
        "",
        "garbage",
        `/${"x".repeat(10_000)}\n`,
        `${root}\0\n`,
        `${pinned("no-newline", "1.9.0")}`,
      ],
    ],
  ];
  for (const [version, texts] of cases) recorded(cache, version, 900, ...texts);
  for (const [version, hours] of [
    ["3.0.0", 600],
    ["3.1.0", 500],
  ] as const)
    release(cache, version, hours);
  const report = collectGarbage(cache, NOW);
  assert.deepEqual(report.kept.sort(), ["3.0.0", "3.1.0"]);
  for (const [version] of cases) assert.ok(report.removed.includes(join(cache, version)), version);
});

await test("a skill record that is not a regular file makes its release foreign and is not followed", (t) => {
  const cache = sandbox(t);
  const outside = sandbox(t);
  const target = join(skill(outside, "folder", pin("1.0.0")), "record");
  writeFileSync(target, `${join(outside, "folder")}\n`);
  const linked = release(cache, "1.0.0", 900);
  symlinkSync(target, join(linked, "skill.link"));
  mkdirSync(join(release(cache, "1.1.0", 900), "skill.dir"));
  for (const [version, hours] of [
    ["2.0.0", 600],
    ["2.1.0", 500],
  ] as const)
    release(cache, version, hours);
  const report = collectGarbage(cache, NOW);
  assert.deepEqual(report.removed, []);
  assert.deepEqual(report.ignored.sort(), ["1.0.0", "1.1.0"]);
  assert.ok(lstatSync(join(linked, "skill.link")).isSymbolicLink());
  assert.ok(existsSync(target));
});

await test("keeps the release just installed, however old", (t) => {
  const cache = sandbox(t);
  for (const [version, hours] of [
    ["1.0.0", 900],
    ["1.1.0", 800],
    ["1.2.0", 700],
    ["1.3.0", 600],
  ] as const)
    release(cache, version, hours);
  const report = collectGarbage(cache, NOW, false, { keep: "1.0.0" });
  assert.deepEqual(report.kept.sort(), ["1.0.0", "1.2.0", "1.3.0"]);
  assert.deepEqual(report.removed, [join(cache, "1.1.0")]);
});

await test("a dry run keeps records and a real run deletes an unprotected one with its release", (t) => {
  const cache = sandbox(t);
  const root = sandbox(t);
  const kept = recorded(cache, "1.0.0", 900, `${skill(root, "kept", pin("1.0.0"))}\n`);
  const dropped = recorded(cache, "1.1.0", 900, `${join(root, "gone")}\n`);
  for (const [version, hours] of [
    ["2.0.0", 600],
    ["2.1.0", 500],
  ] as const)
    release(cache, version, hours);
  const before = readdirSync(cache, { recursive: true, encoding: "utf8" }).sort();
  const dry = collectGarbage(cache, NOW, true);
  assert.deepEqual(readdirSync(cache, { recursive: true, encoding: "utf8" }).sort(), before);
  assert.deepEqual(dry.removed, [join(cache, "1.1.0")]);
  const real = collectGarbage(cache, NOW);
  assert.deepEqual(real, dry);
  assert.ok(!existsSync(dropped));
  assert.ok(existsSync(join(kept, "skill.record0")));
});

await test("engine.txt is read like the launcher: blanks split fields and the first row for the target decides", (t) => {
  const cache = sandbox(t);
  const root = sandbox(t);
  const arm = pin("0.0.0").replace("x64", "arm64");
  const cases: [string, string, boolean][] = [
    ["1.0.0", ` \t1.0.0 \t linux-x64-gnu\t\t${SHA} \t\n`, true],
    ["1.1.0", `${pin("1.1.0", "b".repeat(64))}${pin("1.1.0")}`, false],
    ["1.2.0", `1.2.0 linux-x64-gnu ${SHA}0\n${pin("1.2.0")}`, false],
    ["1.3.0", `${arm}${pin("1.3.0")}`, true],
    ["1.4.0", `1.4.0 linux-x64-gnu ${SHA}\r\n`, false],
    ["1.5.0", pin("1.5.0").slice(0, -1), false],
  ];
  for (const [version, pins] of cases)
    recorded(cache, version, 900, `${skill(root, version, pins)}\n`);
  for (const [version, hours] of [
    ["3.0.0", 600],
    ["3.1.0", 500],
  ] as const)
    release(cache, version, hours);
  const report = collectGarbage(cache, NOW);
  for (const [version, , kept] of cases) assert.equal(report.kept.includes(version), kept, version);
});

await test("a release is checked again just before deletion and kept if a record now pins it", (t) => {
  const cache = sandbox(t);
  const root = sandbox(t);
  const dir = release(cache, "1.0.0", 900);
  for (const [version, hours] of [
    ["2.0.0", 600],
    ["2.1.0", 500],
  ] as const)
    release(cache, version, hours);
  const seen: string[] = [];
  const report = collectGarbage(cache, NOW, false, {
    beforeRemove: (path) => {
      seen.push(path);
      writeFileSync(join(dir, "skill.late"), `${skill(root, "late", pin("1.0.0"))}\n`);
    },
  });
  assert.deepEqual(seen, [join(cache, "1.0.0")]);
  assert.deepEqual(report.removed, []);
  assert.ok(existsSync(join(dir, "skill.late")));
});

await test("links are followed like the launcher follows them, and only ever keep a release", (t) => {
  const cache = sandbox(t);
  const root = sandbox(t);
  const linked = (name: string, target: string) => {
    symlinkSync(target, join(root, name));
    return join(root, name);
  };
  const scriptsLink = join(root, "scripts-link");
  mkdirSync(scriptsLink);
  symlinkSync(
    join(skill(root, "real-scripts", pin("1.1.0")), "scripts"),
    join(scriptsLink, "scripts"),
  );
  const pinsLink = skill(root, "pins-link", "");
  rmSync(join(pinsLink, "scripts", "engine.txt"));
  const realPins = join(skill(root, "real-pins", pin("1.2.0")), "scripts", "engine.txt");
  symlinkSync(realPins, join(pinsLink, "scripts", "engine.txt"));
  // `hop/../deep-skill` means `<root>/deep/deep-skill` because `hop` is a link into `<root>/deep/inner`.
  mkdirSync(join(root, "deep", "inner"), { recursive: true });
  skill(join(root, "deep"), "deep-skill", pin("1.5.0"));
  symlinkSync(join(root, "deep", "inner"), join(root, "hop"));
  const cases: [string, string, boolean][] = [
    ["1.5.0", `${root}/hop/../deep-skill`, true],
    ["1.0.0", linked("folder-link", skill(root, "real-folder", pin("1.0.0"))), true],
    ["1.1.0", scriptsLink, true],
    ["1.2.0", pinsLink, true],
    ["1.3.0", skill(root, "long-pins", pin("1.3.0") + "\n".repeat(100_000)), true],
    ["1.4.0", linked("dangling", join(root, "nowhere")), false],
  ];
  for (const [version, folder] of cases) recorded(cache, version, 900, `${folder}\n`);
  for (const [version, hours] of [
    ["3.0.0", 600],
    ["3.1.0", 500],
  ] as const)
    release(cache, version, hours);
  const report = collectGarbage(cache, NOW);
  for (const [version, , kept] of cases) assert.equal(report.kept.includes(version), kept, version);
  assert.ok(existsSync(realPins));
  assert.ok(existsSync(join(root, "real-folder", "scripts", "engine.txt")));
});

await test("a skill folder whose name is not UTF-8 still pins its release", (t) => {
  const cache = sandbox(t);
  const root = sandbox(t);
  const folder = Buffer.concat([Buffer.from(`${root}/caf`), Buffer.from([0xe9])]);
  let supported = true;
  try {
    mkdirSync(Buffer.concat([folder, Buffer.from("/scripts")]), { recursive: true });
  } catch {
    supported = false;
  }
  // capability: filesystem must support non-UTF-8 names
  if (!supported) return t.skip("this file system refuses names that are not UTF-8");
  writeFileSync(Buffer.concat([folder, Buffer.from("/scripts/engine.txt")]), pin("1.0.0"));
  const dir = recorded(cache, "1.0.0", 900);
  writeFileSync(join(dir, "skill.latin1"), Buffer.concat([folder, Buffer.from("\n")]));
  age(join(dir, "skill.latin1"), 900);
  age(dir, 900);
  release(cache, "3.0.0", 600);
  release(cache, "3.1.0", 500);
  assert.ok(collectGarbage(cache, NOW).kept.includes("1.0.0"));
});

const SOURCE_HASH = "c".repeat(64);
const identityRow = (version: string, target = "linux-x64-gnu", sha = SHA, src = SOURCE_HASH) =>
  `${version} ${target} ${sha} ${src}\n`;

await test("keeps a release referenced by a valid identity-* record and reclaims it once removed", (t) => {
  const cache = sandbox(t);
  release(cache, "1.0.0", 900);
  release(cache, "1.1.0", 800);
  release(cache, "2.0.0", 600);
  release(cache, "2.1.0", 500);
  const idFile = join(cache, `identity-${"d".repeat(64)}`);
  writeFileSync(
    idFile,
    `${identityRow("1.0.0", "darwin-arm64", "b".repeat(64))}${identityRow("1.0.0")}`,
  );

  const first = collectGarbage(cache, NOW);
  assert.deepEqual(first.kept.sort(), ["1.0.0", "2.0.0", "2.1.0"]);
  assert.deepEqual(first.removed, [join(cache, "1.1.0")]);
  assert.ok(existsSync(join(cache, "1.0.0")));
  assert.ok(existsSync(idFile));

  rmSync(idFile);
  const second = collectGarbage(cache, NOW);
  assert.deepEqual(second.kept.sort(), ["2.0.0", "2.1.0"]);
  assert.deepEqual(second.removed, [join(cache, "1.0.0")]);
  assert.ok(!existsSync(join(cache, "1.0.0")));
});

await test("collects the launcher's signed Node bundles unless a record names them", (t) => {
  const cache = sandbox(t);
  const releases = ["1.0.0", "1.1.0", "2.0.0", "2.1.0"];
  for (const [index, version] of releases.entries()) {
    const entry = join(cache, version, `node-bundle-${SHA.slice(0, 12)}`);
    mkdirSync(entry, { recursive: true });
    const files = ["orch.mjs", "orch.mjs.verified"].map((name) => join(entry, name));
    for (const file of files) writeFileSync(file, "x");
    for (const path of [...files, entry, join(cache, version)]) age(path, 900 - 100 * index);
  }
  writeFileSync(join(cache, `identity-${"d".repeat(64)}`), identityRow("1.0.0", "node-bundle"));
  const report = collectGarbage(cache, NOW);
  assert.deepEqual(report.kept.sort(), ["1.0.0", "2.0.0", "2.1.0"]);
  assert.deepEqual([report.removed, report.ignored], [[join(cache, "1.1.0")], []]);
});

await test("a release is checked again against identity-* records just before deletion", (t) => {
  const cache = sandbox(t);
  release(cache, "1.0.0", 900);
  release(cache, "2.0.0", 600);
  release(cache, "2.1.0", 500);
  const idFile = join(cache, `identity-${"e".repeat(64)}`);
  const report = collectGarbage(cache, NOW, false, {
    beforeRemove: () => {
      writeFileSync(idFile, identityRow("1.0.0"));
    },
  });
  assert.deepEqual(report.removed, []);
  assert.deepEqual(report.kept.sort(), ["1.0.0", "2.0.0", "2.1.0"]);
  assert.ok(existsSync(join(cache, "1.0.0")));
});

await test("ignores malformed, oversized, symlinked, FIFO, unreadable, and path-traversal identity-* records", (t) => {
  const cache = sandbox(t);
  const outside = sandbox(t);
  for (const version of ["1.0.0", "1.1.0", "1.2.0", "1.3.0", "1.4.0", "1.5.0", "1.6.0", "1.7.0"])
    release(cache, version, 900);
  release(cache, "2.0.0", 600);
  release(cache, "2.1.0", 500);

  // Malformed / missing newline / extra field / path traversal / oversized
  writeFileSync(join(cache, "identity-malformed"), "not a valid row\n");
  writeFileSync(join(cache, "identity-no-newline"), identityRow("1.0.0").slice(0, -1));
  writeFileSync(
    join(cache, "identity-extra-col"),
    `1.1.0 linux-x64-gnu ${SHA} ${SOURCE_HASH} extra\n`,
  );
  writeFileSync(
    join(cache, "identity-traversal"),
    `../1.2.0 linux-x64-gnu ${SHA} ${SOURCE_HASH}\n`,
  );
  writeFileSync(join(cache, "identity-slash-target"), `1.3.0 linux/../x64 ${SHA} ${SOURCE_HASH}\n`);
  writeFileSync(
    join(cache, "identity-bad-sha"),
    `1.4.0 linux-x64-gnu ${"g".repeat(64)} ${SOURCE_HASH}\n`,
  );
  writeFileSync(join(cache, "identity-oversized"), identityRow("1.5.0") + "\n".repeat(17 * 1024));
  // Valid first row paired with invalid second row rejects the whole file.
  writeFileSync(
    join(cache, "identity-mixed"),
    `${identityRow("1.6.0")}../evil x ${SHA} ${SOURCE_HASH}\n`,
  );

  // Symlink to valid record outside cache must not be followed.
  const outsideRecord = join(outside, "valid");
  writeFileSync(outsideRecord, identityRow("1.7.0"));
  symlinkSync(outsideRecord, join(cache, "identity-symlink"));

  // Directory named identity-* must be ignored.
  mkdirSync(join(cache, "identity-dir"));

  // Unreadable file must not crash gc (skipped as root, where mode 000 is still readable).
  const unreadable = join(cache, "identity-unreadable");
  const testUnreadable = process.getuid?.() !== 0;
  if (testUnreadable) {
    writeFileSync(unreadable, identityRow("1.0.0"));
    chmodSync(unreadable, 0);
  }

  // FIFO must not block gc.
  if (process.platform !== "win32") {
    execFileSync("mkfifo", [join(cache, "identity-fifo")]);
  }

  try {
    const report = collectGarbage(cache, NOW);
    assert.deepEqual(report.kept.sort(), ["2.0.0", "2.1.0"]);
    for (const version of [
      "1.0.0",
      "1.1.0",
      "1.2.0",
      "1.3.0",
      "1.4.0",
      "1.5.0",
      "1.6.0",
      "1.7.0",
    ]) {
      assert.ok(report.removed.includes(join(cache, version)), version);
      assert.ok(!existsSync(join(cache, version)), version);
    }
    assert.ok(lstatSync(join(cache, "identity-symlink")).isSymbolicLink());
    assert.ok(existsSync(outsideRecord));
  } finally {
    if (testUnreadable) chmodSync(unreadable, 0o600);
  }
});
