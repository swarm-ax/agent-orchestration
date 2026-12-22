// The fleet supervisor's plan index (#615 S3a): a quiet tick only lists and lstats the plans dir
// and writes nothing; changed, new and deleted plans are re-read or dropped; a stale, corrupt or
// foreign index is rebuilt visibly; an unparsed or unreadable plan is reported on every tick.
import assert from "node:assert/strict";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";

import { indexPlans, readPlans } from "./entry.ts";

const INDEX = ".supervision.index.json";
const HOUR_AGO = new Date(Date.now() - 3_600_000);
// chmod does not keep root out, so the access cases return early as root.
const isRoot = process.getuid?.() === 0;

function withDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "orch-supervision-index-"));
  try {
    run(dir);
  } finally {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
}

function plan(slug: string, fields: readonly string[], rows: readonly string[]): string {
  return [
    `# ${slug}`,
    "",
    "## Current state",
    "",
    ...fields,
    "",
    "| ID | Item | State | Needs owner | Threads |",
    "| --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
}

const row = (id: string) => `| ${id} | ${id} | in progress | no | w-${id} |`;

/** Write files and move their mtime an hour back, out of the racy window. */
function put(dir: string, files: Readonly<Record<string, string | Buffer>>): void {
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(dir, name), text);
    utimesSync(join(dir, name), HOUR_AGO, HOUR_AGO);
  }
}

const options = (dir: string, extra: Partial<Parameters<typeof indexPlans>[1]> = {}) => ({
  maxChars: 200,
  home: dir,
  ...extra,
});

const outputs = (index: ReturnType<typeof indexPlans>) => ({
  plans: index.plans,
  notes: index.notes,
  unparsed: index.unparsed,
});

const fingerprint = (path: string) => {
  const info = lstatSync(path, { bigint: true });
  return [info.ino, info.mtimeNs];
};

const DEFER = "the local tick defers to the LLM tick until it is repaired";
const BUILT = "rebuilt the plan index ~/.supervision.index.json: it did not exist";

function mixed(dir: string): void {
  put(dir, {
    "one.md": plan("one", ["- Owner thread: own-1", "- Repo: Owner/One"], [row("a")]),
    "two.md": plan("two", ["- Repository: `o/two`"], [row("b"), row("c")]),
    "brief.md": "# A brief\n\nNo table here.\n",
    "bad.md": plan("bad", ["- Owner thread: own-1"], [row("a").slice(0, -2), row("b")]),
    "utf.md": Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0a]),
    "notes.log.md": plan("notes", [], [row("x")]),
    "__proto__.md": plan("__proto__", ["- Owner thread: own-2"], [row("p")]),
  });
}

void test("a cold index reads every plan once and gives readPlans' output plus the repository", () => {
  withDir((dir) => {
    mixed(dir);
    const cold = indexPlans(dir, options(dir));
    const direct = readPlans(dir, 200, dir);
    assert.deepEqual(outputs(cold), { ...direct, notes: [BUILT, ...direct.notes] });
    assert.deepEqual(
      cold.plans.map((entry) => [entry.slug, entry.owner, entry.repo]),
      [
        ["__proto__", "own-2", null],
        ["bad", "own-1", null],
        ["one", "own-1", "owner/one"],
        ["two", null, "o/two"],
      ],
    );
    assert.deepEqual(cold.unparsed, ["bad", "utf"]);
    assert.deepEqual([cold.read, cold.parsed, cold.written], [6, 6, true]);
    const index = JSON.parse(readFileSync(join(dir, INDEX), "utf8")) as {
      v: number;
      entries: Record<string, { kind: string }>;
    };
    assert.equal(index.v, 1);
    assert.deepEqual(
      Object.entries(index.entries)
        .map(([name, entry]) => [name, entry.kind])
        .sort(([a], [b]) => (a === b ? 0 : (a ?? "") < (b ?? "") ? -1 : 1)),
      [
        ["__proto__.md", "plan"],
        ["bad.md", "unparsed"],
        ["brief.md", "other"],
        ["one.md", "plan"],
        ["two.md", "plan"],
        ["utf.md", "unparsed"],
      ],
    );
    assert.equal(lstatSync(join(dir, INDEX)).mode & 0o777, 0o600);
    assert.equal(Object.hasOwn(Object.prototype, "polluted"), false);
  });
});

void test("100 quiet plans across 100 repos: the warm tick reads no file and writes nothing", () => {
  withDir((dir) => {
    const files: Record<string, string> = {};
    for (let index = 0; index < 100; index++)
      files[`p${index}.md`] = plan(
        `p${index}`,
        [`- Owner thread: own-${index % 14}`, `- Repo: org${index}/repo${index}`],
        [row("a"), row("b")],
      );
    put(dir, { ...files, "bad.md": plan("bad", [], [row("a").slice(0, -2)]) });
    const cold = indexPlans(dir, options(dir));
    assert.deepEqual([cold.read, cold.parsed, cold.plans.length], [101, 101, 100]);
    const before = fingerprint(join(dir, INDEX));
    for (let tick = 0; tick < 3; tick++) {
      const warm = indexPlans(dir, options(dir));
      assert.deepEqual([warm.read, warm.parsed, warm.written], [0, 0, false]);
      assert.deepEqual(warm.plans, cold.plans);
      assert.deepEqual(warm.unparsed, ["bad"]);
      assert.deepEqual(warm.notes, [
        `could not read the Items table in ~/bad.md (1 row wider or narrower than the header); ${DEFER}`,
      ]);
    }
    assert.deepEqual(fingerprint(join(dir, INDEX)), before);
    assert.deepEqual(new Set(cold.plans.map((entry) => entry.repo)).size, 100);
  });
});

void test("changed and new plans are re-read and deleted ones leave the index", () => {
  withDir((dir) => {
    mixed(dir);
    indexPlans(dir, options(dir));
    unlinkSync(join(dir, "two.md"));
    put(dir, {
      "one.md": plan("one", ["- Owner thread: own-9"], [row("a"), row("z")]),
      "new.md": plan("new", [], [row("n")]),
    });
    const next = indexPlans(dir, options(dir));
    assert.deepEqual([next.read, next.parsed, next.written], [2, 2, true]);
    assert.deepEqual(outputs(next), readPlans(dir, 200, dir));
    const index = JSON.parse(readFileSync(join(dir, INDEX), "utf8")) as {
      entries: Record<string, unknown>;
    };
    assert.deepEqual(
      Object.keys(index.entries).sort((a, b) => (a < b ? -1 : 1)),
      ["__proto__.md", "bad.md", "brief.md", "new.md", "one.md", "utf.md"],
    );
  });
});

void test("a same-size rewrite with the old mtime, or a swap to another inode, is still re-read", () => {
  withDir((dir) => {
    put(dir, { "one.md": plan("one", ["- Owner thread: own-1"], [row("a")]) });
    indexPlans(dir, options(dir));
    put(dir, { "one.md": plan("one", ["- Owner thread: own-2"], [row("a")]) });
    const rewritten = indexPlans(dir, options(dir));
    assert.deepEqual([rewritten.read, rewritten.parsed], [1, 1]);
    assert.equal(rewritten.plans[0]?.owner, "own-2");
    put(dir, { "swap.tmp": plan("one", ["- Owner thread: own-3"], [row("a")]) });
    renameSync(join(dir, "swap.tmp"), join(dir, "one.md"));
    const swapped = indexPlans(dir, options(dir));
    assert.deepEqual([swapped.read, swapped.parsed], [1, 1]);
    assert.equal(swapped.plans[0]?.owner, "own-3");
  });
});

void test("racy entries are re-read and hashed until they settle, then written once", () => {
  withDir((dir) => {
    writeFileSync(join(dir, "one.md"), plan("one", ["- Owner thread: own-1"], [row("a")]));
    writeFileSync(join(dir, "two.md"), plan("two", [], [row("b")]));
    const now = Date.now();
    const cold = indexPlans(dir, options(dir, { clock: () => now }));
    assert.deepEqual([cold.read, cold.parsed, cold.written], [2, 2, true]);
    const racy = indexPlans(dir, options(dir, { clock: () => now }));
    assert.deepEqual([racy.read, racy.parsed, racy.written], [2, 0, false]);
    const settled = indexPlans(dir, options(dir, { clock: () => now + 10_000 }));
    assert.deepEqual([settled.read, settled.parsed, settled.written], [2, 0, true]);
    const quiet = indexPlans(dir, options(dir, { clock: () => now + 20_000 }));
    assert.deepEqual([quiet.read, quiet.parsed, quiet.written], [0, 0, false]);
    assert.deepEqual(quiet.plans, cold.plans);
  });
});

void test("a corrupt, foreign or tampered index is rebuilt from the plans with one note", () => {
  withDir((dir) => {
    mixed(dir);
    const cold = indexPlans(dir, options(dir));
    const good = JSON.parse(readFileSync(join(dir, INDEX), "utf8")) as Record<string, unknown>;
    const entries = good.entries as Record<string, Record<string, unknown>>;
    const one = entries["one.md"] ?? {};
    const cases: [string, string][] = [
      ["{not json", "it is not valid JSON"],
      [JSON.stringify({ ...good, v: 2 }), "it has another version"],
      [
        JSON.stringify({ ...good, for: { max_chars: 10, home: dir } }),
        "it was written for other reader settings",
      ],
      [
        JSON.stringify({ ...good, entries: { ...entries, "one.md": { ...one, stamp: "1:2" } } }),
        "it holds an invalid entry",
      ],
      [
        JSON.stringify({
          ...good,
          entries: { ...entries, "one.md": { ...one, plan: { slug: "one", items: 3 } } },
        }),
        "it holds an invalid entry",
      ],
      [
        `{"v":1,"written_at":"x","for":{},"entries":{"__proto__":{"polluted":true}}}`,
        "it has an invalid header",
      ],
      [
        `{"v":1,"written_at":${JSON.stringify(good.written_at)},"for":${JSON.stringify(good.for)},"entries":{"__proto__":{"polluted":true}}}`,
        "it holds an invalid entry",
      ],
      ["[]", "it is not valid JSON"],
    ];
    for (const [text, reason] of cases) {
      writeFileSync(join(dir, INDEX), text);
      const rebuilt = indexPlans(dir, options(dir));
      const note = `rebuilt the plan index ~/.supervision.index.json: ${reason}`;
      assert.deepEqual(
        outputs(rebuilt),
        { ...outputs(cold), notes: [note, ...cold.notes.slice(1)] },
        text,
      );
      assert.deepEqual([rebuilt.read, rebuilt.written], [6, true], text);
      assert.equal(Object.hasOwn(Object.prototype, "polluted"), false);
      assert.equal(({} as Record<string, unknown>).polluted, undefined);
    }
    const forced = indexPlans(dir, options(dir, { rebuild: true }));
    assert.deepEqual([forced.read, forced.written], [6, true]);
    assert.deepEqual(outputs(forced), { ...outputs(cold), notes: cold.notes.slice(1) });
  });
});

void test("the index is never read or written through a symlink", () => {
  withDir((root) => {
    const dir = join(root, "plans");
    const outside = join(root, "outside.json");
    writeFileSync(outside, "keep");
    mkdirSync(dir);
    put(dir, { "one.md": plan("one", ["- Owner thread: own-1"], [row("a")]) });
    symlinkSync(outside, join(dir, INDEX));
    const result = indexPlans(dir, options(dir, { home: root }));
    assert.deepEqual(result.notes, [
      "rebuilt the plan index ~/plans/.supervision.index.json: it is not a regular file or is larger than 67108864 bytes; remove it",
      "could not write the plan index ~/plans/.supervision.index.json; make it a regular file in a writable plans dir",
    ]);
    assert.deepEqual([result.plans.length, result.written], [1, false]);
    assert.equal(readFileSync(outside, "utf8"), "keep");
    assert.ok(lstatSync(join(dir, INDEX)).isSymbolicLink());
    assert.deepEqual(readdirSync(dir).sort(), [INDEX, "one.md"]);
  });
});

void test("an unreadable plan is reported on every tick and read again once access returns", () => {
  if (isRoot) return;
  withDir((dir) => {
    put(dir, {
      "one.md": plan("one", ["- Owner thread: own-1"], [row("a")]),
      "two.md": plan("two", [], [row("b")]),
    });
    chmodSync(join(dir, "two.md"), 0o000);
    const note =
      "unreadable pause state in ~/two.md; restore file access or repair its pause record";
    const first = indexPlans(dir, options(dir));
    assert.deepEqual([first.unparsed, first.notes], [["two"], [BUILT, note]]);
    const second = indexPlans(dir, options(dir));
    assert.deepEqual([second.unparsed, second.notes], [["two"], [note]]);
    assert.deepEqual([second.read, second.written], [1, false]);
    chmodSync(join(dir, "two.md"), 0o644);
    const fixed = indexPlans(dir, options(dir));
    assert.deepEqual([fixed.unparsed, fixed.notes, fixed.plans.length], [[], [], 2]);
  });
});

void test("a plans dir the index cannot be written to still gives the plans and a repair note", () => {
  if (isRoot) return;
  withDir((dir) => {
    put(dir, { "one.md": plan("one", ["- Owner thread: own-1"], [row("a")]) });
    chmodSync(dir, 0o555);
    const result = indexPlans(dir, options(dir));
    assert.deepEqual(result.notes, [
      BUILT,
      "could not write the plan index ~/.supervision.index.json; make it a regular file in a writable plans dir",
    ]);
    assert.deepEqual([result.plans.length, result.written], [1, false]);
    assert.deepEqual(readdirSync(dir), ["one.md"]);
  });
});

void test("the repository comes from Current state Repo or Repository as owner/name", () => {
  withDir((dir) => {
    const cases: [string[], string | null][] = [
      [["- Repo: Owner/Name"], "owner/name"],
      [["- Repository: `o/r`"], "o/r"],
      [["- Repo: https://github.com/O/R.git"], "o/r"],
      [["- Repo: https://user:secret@git.example.com/o/r/pull/7"], "o/r"],
      [["- Repo: https://github.com/o/r/"], "o/r"],
      [["- Forge repo: o/forge"], "o/forge"],
      [["- Repo: a/first", "- Repo: b/last"], "b/last"],
      [["- Repo: not a repo"], null],
      [["- Repo: o/.."], null],
      [["- Repo: https://github.com/only-owner"], null],
      [[], null],
    ];
    const files: Record<string, string> = {};
    cases.forEach(([fields], index) => {
      files[`c${index}.md`] = plan(`c${index}`, fields, [row("a")]);
    });
    files["outside.md"] = [
      "# outside",
      "",
      "- Repo: o/early",
      "",
      plan("outside", [], [row("a")]),
    ].join("\n");
    put(dir, files);
    const repos = new Map(
      indexPlans(dir, options(dir)).plans.map((entry) => [entry.slug, entry.repo]),
    );
    cases.forEach(([fields, expected], index) => {
      assert.equal(repos.get(`c${index}`), expected, fields.join(" / "));
    });
    assert.equal(repos.get("outside"), null);
    const direct = new Map(readPlans(dir, 200, dir).plans.map((entry) => [entry.slug, entry.repo]));
    assert.deepEqual(direct, repos);
  });
});
