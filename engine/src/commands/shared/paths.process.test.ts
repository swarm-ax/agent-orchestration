import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { absPath, expandUser } from "./paths.ts";

const PATHS = [
  "",
  ".",
  "a/../b",
  "/a//b/./c/..",
  "//a/../b",
  "///a",
  "/..",
  "~",
  "~/",
  "~/x/..",
  "a/~",
];
const HOMES = ["/home/u", "/home/u//", "", "/", "rel"];
const PY = `
import json, os, sys
out = []
for home in json.loads(sys.argv[1]):
    os.environ["HOME"] = home
    for path in json.loads(sys.argv[2]):
        out.append([os.path.expanduser(path), os.path.abspath(os.path.expanduser(path))])
print(json.dumps(out))
`;

await test("expandUser and absPath answer as os.path does", () => {
  const cwd = "/tmp";
  const run = spawnSync("python3", ["-c", PY, JSON.stringify(HOMES), JSON.stringify(PATHS)], {
    cwd,
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  const mine = HOMES.flatMap((home) =>
    PATHS.map((path) => [expandUser(path, home), absPath(path, cwd, home)]),
  );
  assert.deepEqual(mine, JSON.parse(run.stdout));
});

await test("another user's home, or no HOME, needs the password database", () => {
  for (const [path, home] of [
    ["~other", "/h"],
    ["~other/x", "/h"],
    ["~", undefined],
  ] as const) {
    assert.equal(expandUser(path, home), undefined);
    assert.equal(absPath(path, "/tmp", home), undefined);
  }
  assert.equal(expandUser("plain", undefined), "plain");
});
