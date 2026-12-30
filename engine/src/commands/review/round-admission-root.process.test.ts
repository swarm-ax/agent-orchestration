import assert from "node:assert/strict";
import { test } from "node:test";

import { parseReviewRound } from "../shared/namespace.ts";
import { makeBox, makeRepo, NOW } from "./cra5a-fixtures.process.test.ts";
import { anchorRepoDir } from "./report-text.ts";
import { admitRound } from "./round-admission.ts";

void test("admission keeps a checkout's leading double slash, as abspath does", () => {
  const { cwd } = makeRepo();
  const { tsLedger, assets, env } = makeBox("preferences: {}\n");
  const flags = [
    "--ref",
    "topic",
    "--self",
    "--assets",
    assets,
    "--ledger",
    tsLedger,
    "--now",
    NOW,
  ];
  const parsed = parseReviewRound(["review-round", ...flags, "--repo-dir", "/" + cwd], {
    cwd,
    home: env.HOME,
  });
  assert.equal(parsed.status, "ok");
  anchorRepoDir(parsed.namespace, cwd, env.HOME);
  assert.equal(admitRound(parsed.namespace, cwd, env).root, "/" + cwd);
});
