// #617 twin replay T1: the tree snapshot of one engine's copy, the paths a call touched, and the
// byte-for-byte check a deferred call must pass.
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { capped, same, sha256, snapshot, touched, UNREAD } from "./tree.ts";

/** A snapshot time long after every ctime here, so that no file is fresh. */
const LATER = Date.now() + 3_600_000;

/** `work(root)` over a scratch folder holding `a.json`, `d/b.jsonl` and the link `l` to `a.json`. */
function scratch(work: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "ao-twin-tree-"));
  try {
    mkdirSync(join(root, "d"));
    writeFileSync(join(root, "a.json"), "{}\n");
    writeFileSync(join(root, "d", "b.jsonl"), '{"n":1}\n');
    symlinkSync("a.json", join(root, "l"));
    chmodSync(join(root, "a.json"), 0o640);
    chmodSync(join(root, "d"), 0o1750);
    work(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** `change()` again until the coarse kernel clock gives `path` a new ctime. */
function newCtime(path: string, change: () => void): void {
  const old = lstatSync(path, { bigint: true }).ctimeNs;
  for (let tries = 0; tries < 100_000; tries++) {
    change();
    if (lstatSync(path, { bigint: true }).ctimeNs !== old) return;
  }
  assert.fail("the ctime never moved");
}

void test("a snapshot keys every entry by its relative path with kind, mode and hash", () => {
  scratch((root) => {
    const tree = snapshot(root);
    assert.deepEqual([...tree.keys()].sort(), [".", "a.json", "d", "d/b.jsonl", "l"]);
    assert.equal(tree.get(".")?.kind, "dir", "the root is in the tree");
    assert.equal(tree.get("a.json")?.kind, "file");
    assert.equal(tree.get("a.json")?.mode, 0o640);
    assert.equal(tree.get("a.json")?.digest, sha256("{}\n"));
    assert.equal(tree.get("d")?.kind, "dir");
    assert.equal(tree.get("d")?.mode, 0o1750, "the sticky bit is a permission bit");
    assert.equal(tree.get("d")?.digest, "");
    assert.equal(tree.get("d/b.jsonl")?.digest, sha256('{"n":1}\n'));
    assert.equal(tree.get("l")?.kind, "link");
    assert.equal(tree.get("l")?.digest, sha256("a.json"));
  });
});

void test("a snapshot hashes again only the files whose ctime changed", () => {
  scratch((root) => {
    const hashed: string[] = [];
    const count = (path: string): string => {
      hashed.push(path.slice(root.length + 1));
      return "h";
    };
    const first = snapshot(root, undefined, count, LATER);
    assert.deepEqual(hashed.sort(), ["a.json", "d/b.jsonl"]);
    hashed.length = 0;
    const file = join(root, "d", "b.jsonl");
    newCtime(file, () => writeFileSync(file, '{"n":2}\n'));
    const second = snapshot(root, first, count, LATER);
    assert.deepEqual(hashed, ["d/b.jsonl"]);
    assert.equal(second.get("a.json")?.digest, "h");
  });
});

void test("a file whose ctime was under a second old lends no hash", () => {
  scratch((root) => {
    const hashed: string[] = [];
    const count = (path: string): string => {
      hashed.push(path.slice(root.length + 1));
      return "h";
    };
    const ctime = Number(lstatSync(join(root, "a.json"), { bigint: true }).ctimeNs / 1_000_000n);
    const first = snapshot(root, undefined, count, ctime + 500);
    assert.equal(first.get("a.json")?.fresh, true);
    hashed.length = 0;
    snapshot(root, first, count, ctime + 500);
    assert.deepEqual(hashed.sort(), ["a.json", "d/b.jsonl"], "half a second old");
    const later = snapshot(root, undefined, count, ctime + 1500);
    assert.equal(later.get("a.json")?.fresh, false, "a second and a half old");
  });
});

void test("a same-size rewrite that restores the mtime is still seen", () => {
  scratch((root) => {
    const file = join(root, "a.json");
    utimesSync(file, 1000, 1000);
    const before = snapshot(root, undefined, undefined, LATER);
    newCtime(file, () => {
      writeFileSync(file, "[]\n");
      utimesSync(file, 1000, 1000);
    });
    const after = snapshot(root, before, undefined, LATER);
    assert.deepEqual(touched(before, after), ["a.json"]);
    assert.equal(same(before, after), false);
  });
});

void test("a new ctime alone, with the bytes, mode and mtime kept, is no write", () => {
  scratch((root) => {
    const file = join(root, "a.json");
    utimesSync(file, 1000, 1000);
    const before = snapshot(root);
    newCtime(file, () => utimesSync(file, 1000, 1000));
    const after = snapshot(root, before);
    assert.deepEqual(touched(before, after), []);
    assert.equal(same(before, after), true);
  });
});

void test("touched lists added, removed, rewritten, re-moded and re-timed files and links", () => {
  scratch((root) => {
    const before = snapshot(root);
    assert.deepEqual(touched(before, snapshot(root)), []);
    writeFileSync(join(root, "new.tick.json"), "{}");
    unlinkSync(join(root, "l"));
    writeFileSync(join(root, "d", "b.jsonl"), '{"n":1}\n{"n":2}\n');
    chmodSync(join(root, "a.json"), 0o600);
    assert.deepEqual(touched(before, snapshot(root)), [
      "a.json",
      "d/b.jsonl",
      "l",
      "new.tick.json",
    ]);
  });
  scratch((root) => {
    const before = snapshot(root);
    utimesSync(join(root, "a.json"), 1, 2);
    assert.deepEqual(touched(before, snapshot(root)), ["a.json"]);
  });
  scratch((root) => {
    const before = snapshot(root);
    lutimesSync(join(root, "l"), 1, 2);
    assert.deepEqual(touched(before, snapshot(root)), ["l"], "a re-timed link");
  });
});

void test("touched counts a folder when it is added, removed or re-moded, not for new files in it", () => {
  scratch((root) => {
    const before = snapshot(root);
    writeFileSync(join(root, "d", "c.json"), "1");
    assert.deepEqual(touched(before, snapshot(root)), ["d/c.json"]);
    mkdirSync(join(root, "e"));
    chmodSync(join(root, "d"), 0o700);
    assert.deepEqual(touched(before, snapshot(root)), ["d", "d/c.json", "e"]);
  });
});

void test("same holds only when every entry keeps its bytes, mode and times", () => {
  scratch((root) => {
    const before = snapshot(root);
    assert.equal(same(before, snapshot(root)), true);
    utimesSync(join(root, "a.json"), 1, 2);
    assert.equal(same(before, snapshot(root)), false);
  });
  scratch((root) => {
    const before = snapshot(root);
    writeFileSync(join(root, "d", "tmp"), "");
    unlinkSync(join(root, "d", "tmp"));
    utimesSync(join(root, "d"), 1, 2);
    assert.equal(same(before, snapshot(root)), false, "a folder whose times changed");
  });
  scratch((root) => {
    const before = snapshot(root);
    mkdirSync(join(root, "e"));
    assert.equal(same(before, snapshot(root)), false, "a new empty folder");
  });
  scratch((root) => {
    utimesSync(join(root, "d"), 1000, 1000);
    const before = snapshot(root);
    writeFileSync(join(root, "d", "c.json"), "1");
    utimesSync(join(root, "d"), 1000, 1000);
    assert.equal(
      same(before, snapshot(root)),
      false,
      "a new file under a folder whose times were put back",
    );
  });
  scratch((root) => {
    const before = snapshot(root);
    chmodSync(join(root, "a.json"), 0o600);
    assert.equal(same(before, snapshot(root)), false, "a re-moded file");
  });
  scratch((root) => {
    const before = snapshot(root);
    utimesSync(root, 1, 2);
    assert.equal(same(before, snapshot(root)), false, "a root whose times changed");
    chmodSync(root, 0o755);
    assert.deepEqual(touched(before, snapshot(root)), ["."], "a re-moded root");
  });
});

void test("touched and same see bytes that changed under the same times", () => {
  scratch((root) => {
    const before = snapshot(root);
    const entries = [...before].map(([path, entry]) =>
      path === "d/b.jsonl"
        ? ([path, { ...entry, digest: "x" }] as const)
        : ([path, entry] as const),
    );
    const after = new Map(entries);
    assert.deepEqual(touched(before, after), ["d/b.jsonl"]);
    assert.equal(same(before, after), false);
  });
});

void test("a file read short of the size it shows gives no bytes, as one cut while read", () => {
  // A sysfs file shows 4096 bytes and holds a few.
  const short = "/sys/devices/system/cpu/online";
  if (existsSync(short)) assert.equal(capped(short), undefined);
  scratch((root) => assert.deepEqual(capped(join(root, "a.json")), Buffer.from("{}\n")));
});

void test("a folder holding a name not in UTF-8 is unread, as no path names it; others read as before", () => {
  scratch((root) => {
    // U+FFFD, which a lossy reading of 0xFF gives, 0xFF and U+FFFD, and a name led by U+FEFF.
    writeFileSync(join(root, "d", "\uFFFD"), "a");
    writeFileSync(join(root, "d", "\xFF\uFFFD"), "b");
    writeFileSync(join(root, "\uFEFFbom"), "c");
    const read = snapshot(root);
    assert.deepEqual(
      ["d/\uFFFD", "d/\xFF\uFFFD", "\uFEFFbom"].map((path) => read.get(path)?.digest),
      [sha256("a"), sha256("b"), sha256("c")],
    );
    writeFileSync(Buffer.from(join(root, "d", "\xFF"), "latin1"), "d");
    const tree = snapshot(root);
    assert.deepEqual(
      [tree.get("d")?.digest, [...tree.keys()].filter((path) => path.startsWith("d/"))],
      [UNREAD, []],
    );
  });
});

void test("a link's target is hashed as its bytes", () => {
  scratch((root) => {
    // The byte 0xFF, which a lossy reading makes U+FFFD, and U+FFFD itself.
    symlinkSync(Buffer.from("\xFF", "latin1"), join(root, "raw"));
    symlinkSync("\uFFFD", join(root, "rep"));
    const tree = snapshot(root);
    assert.deepEqual(
      [tree.get("raw")?.digest, tree.get("rep")?.digest],
      [sha256(Buffer.from([0xff])), sha256("\uFFFD")],
    );
  });
});
