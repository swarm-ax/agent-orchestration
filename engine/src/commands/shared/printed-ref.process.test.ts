// A printed command names the URL a fetch remote of the checkout proves for a stored flattened label.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { orchCommand } from "../landing/command.ts";
import { capActions } from "../review/board-caps.ts";
import { escalateStep } from "../review/report-lines.ts";
import { safeRef } from "./flat-ref.ts";

const work = mkdtempSync(join(tmpdir(), "printed-ref-"));
after(() => rmSync(work, { recursive: true, force: true }));
const env = { PATH: process.env.PATH ?? "", HOME: work, GIT_CONFIG_NOSYSTEM: "1" };
spawnSync("git", ["init", "-q"], { cwd: work, env });
spawnSync("git", ["remote", "add", "origin", "https://github.com/owner/repo.git"], {
  cwd: work,
  env,
});

const FLAT = "https:-github.com-owner-repo-pull-42";
const PR = "https://github.com/owner/repo/pull/42";

void test("a printed command names the URL a remote proves for a stored flattened label", () => {
  assert.equal(safeRef(FLAT, [work]), PR);
  assert.equal(
    orchCommand({ repo_dir: work }, "review-round", ["--cap", "--ref", FLAT], []),
    `orch.py review-round --cap --ref ${PR}`,
  );
  const other = "https:-github.com-some-other-pull-9";
  assert.equal(
    orchCommand({ repo_dir: work }, "land-check", ["--ref", other], []),
    `orch.py land-check --ref ${other}`,
  );
  assert.equal(safeRef("item-7", [work]), "item-7");
});

void test("printed commands resolve from the checkout named, not the process cwd", () => {
  for (const name of ["repo", "repo_dir"])
    assert.equal(
      orchCommand({ [name]: work }, "land-check", ["--ref", FLAT], []),
      `orch.py land-check --ref ${PR}`,
    );
  assert.equal(
    orchCommand({ repo: work, ref: FLAT }, "land-check", [], ["ref"]),
    `orch.py land-check --ref ${PR}`,
  );
  const [first] = capActions(
    FLAT,
    { rounds: new Map(), decision: { decision: "stop" } },
    { max_rounds: 3, stop_on_regression: true, after_cap_blocking: [] },
    (label) => label,
    { cwd: work, env },
  );
  assert.equal(first, `${FLAT}: review cap stop; run ${PR}`);
  assert.ok(escalateStep(FLAT, "rung", 0, 3, [work]).includes(` --ref ${PR} `));
});
