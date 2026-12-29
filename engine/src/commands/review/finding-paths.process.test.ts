// A review round with blocking findings records the reviewed paths (#618 P2-B), and the launch
// brief's projection reads them as path antibodies.
import assert from "node:assert/strict";
import { test } from "node:test";

import { recentPathAntibodies } from "../../brief-ledger.ts";
import { repository } from "../landing/forge/merged-lineage-harness.process.test.ts";
import { withFindingPaths } from "./finding-paths.ts";
import type { Row } from "./projection.ts";
import { namespaces, pr, ranged, run, stateOf } from "./round-e2e-harness.process.test.ts";

const found = (base: string, head: string, fields: Row = {}): Row => ({
  result: "findings",
  finding_classes: { security: 1 },
  base,
  head,
  ...fields,
});

void test("a recorded review round with blocking findings feeds path antibodies", () => {
  const { cwd, base, head, keys } = pr("finding-paths-e2e");
  const argv = ["--ref", "12", "--run-id", "r1", "--result", "findings"];
  const classes = ["--finding-class", "security=1", ...ranged(base, head)];
  const [ns] = namespaces(cwd, [[...argv, ...classes]]) as [Row];
  const ref = keys.rows[3]?.[0] ?? "";
  const got = run(ns, stateOf(keys.repo, ref), { cwd, base, head });
  assert.equal(got.rc, 0);
  const paths = ["docs/x.md", "lib/b.ts", "src/a.ts"];
  assert.deepEqual(got.ledger.at(-1)?.paths, paths);
  const file = String(ns.ledger);
  const ledger = { file, repo: keys.repo, aliases: new Map(), nowMs: Date.now() };
  const antibodies = recentPathAntibodies(ledger);
  assert.deepEqual(
    antibodies.map((item) => [item.path, item.weight]),
    paths.map((path) => [path, 1]),
  );
  assert.equal(antibodies[0]?.invariant, `Avoid security regression (from ${ref})`);
});

void test("only a blocking non-clean row with full commit IDs gets paths", () => {
  const { cwd, write, commit } = repository("finding-paths-unit");
  write("README.md", "# r\n");
  const base = commit("base");
  for (let index = 0; index < 70; index++) write(`src/f${String(index).padStart(2, "0")}`, "x\n");
  write("a:b", "x\n");
  write("src/tab\there", "x\n");
  const head = commit("change");
  const paths = withFindingPaths(found(base, head), cwd).paths as string[];
  assert.equal(paths.length, 64);
  assert.deepEqual(paths.slice(0, 2), ["src/f00", "src/f01"]);
  const rows: [Row, string | undefined][] = [
    [found(base, head, { result: "clean" }), cwd],
    [found(base, head, { finding_classes: { "follow-up": 1 } }), cwd],
    [found(base, head, { finding_classes: { security: 0 } }), cwd],
    [found(base, head, { finding_classes: null }), cwd],
    [found(base, head, { paths: ["kept"] }), cwd],
    [found("main", head), cwd],
    [found(base, "f".repeat(40)), cwd],
    [found(head, head), cwd],
    [found(base, head), `${cwd}/absent`],
    [found(base, head), undefined],
  ];
  for (const [row, dir] of rows) assert.equal(withFindingPaths(row, dir), row);
});

void test("a base ahead of the merge base adds none of its own changes", () => {
  const { cwd, write, commit } = repository("finding-paths-moved-base");
  write("README.md", "# r\n");
  const root = commit("root");
  write("main.ts", "x\n");
  const base = commit("main moved");
  write("main.ts", "y\n");
  const tip = commit("main moved again");
  write("branch.ts", "x\n");
  const head = commit("branch");
  assert.deepEqual(withFindingPaths(found(root, head), cwd).paths, ["branch.ts", "main.ts"]);
  assert.deepEqual(withFindingPaths(found(tip, head), cwd).paths, ["branch.ts"]);
  assert.notEqual(base, tip);
});
