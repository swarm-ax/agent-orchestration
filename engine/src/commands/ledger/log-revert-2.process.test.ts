import { symlinkSync } from "node:fs";
import { join } from "node:path";

import { c, checkout, d, git, runCases, rx, type Box, type Case } from "./harness.process.test.ts";

const hub = (box: Box): void => {
  checkout(box);
  git(box, "remote", "add", "origin", "https://github.com/o/r.git");
};

const revert = (name: string): string[] => [
  "log",
  "--event",
  "revert",
  "--repo",
  "r",
  "--ref",
  name,
  "--now",
  "2026-01-01T00:00:00+00:00",
];
const cases: Case[] = [
  c("revert a label with spaces", [revert("change one")], { has: rx`"ref":"change-one"` }),
  c("revert a path-like label", [revert("feature/task")], { has: rx`"ref":"feature-task"` }),
  c("revert a short forge ref", [revert("o/r#12")], { has: rx`"ref":"o-r#12"` }),
  c("revert a forge URL", [revert("https://github.com/o/r/pull/12")]),
  c("revert a forge URL with fetch proof", [revert("https://github.com/o/r/pull/12")], {
    setup: hub,
  }),
  c("revert a qualified forge ref with fetch proof", [revert("github.com/o/r#12")], { setup: hub }),
  c(
    "revert redacts a URL in its note",
    [[...revert("change one"), "--note=https://example.test/changes/reverted"]],
    { has: rx`"note":"https:reverted"` },
  ),
  d("an unmodelled ref defers without writing", [revert("pr#12")]),
  d("an unsafe lock defers without writing", [revert("change one")], {
    setup: (box) => symlinkSync("missing", join(box.home, "ledger.jsonl.write.lock.sqlite-wal")),
  }),
];
await runCases(cases);
