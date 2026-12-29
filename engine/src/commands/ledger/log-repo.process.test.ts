import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { c, checkout, git, runCases, rx, type Case } from "./harness.process.test.ts";

const revert = [
  "log",
  "--event",
  "revert",
  "--ref",
  "item-1",
  "--now",
  "2026-01-01T00:00:00+00:00",
];
const origin = (url: string, has: RegExp, extra: Partial<Case> = {}): Case =>
  c(`derive revert from ${url}`, [revert], {
    setup(box) {
      checkout(box);
      git(box, "config", "remote.origin.url", url);
    },
    has,
    ...extra,
  });
const long = "a".repeat(81);
await runCases([
  origin("https://example.org/a/Mi%20Repo.git///?x=2#x", rx`"repo":"Mi Repo"`),
  origin("ssh://git@[::1]:22/team/Équipe.git", rx`"repo":"\\u00c9quipe"`),
  origin("git@host:group/_Case.GIT/", rx`"repo":"_Case.GIT"`),
  origin("C:\\team\\My Project.git\\", rx`"repo":"My Project"`),
  origin(`/local/${long}.git`, rx`"repo":"a{81}"`),
  origin("https://[bad/team/wrong.git", rx`"repo":"work"`),
  origin("git@host:WT-temp.git", rx`"repo":"Final Name"`, {
    home: {
      "assets.yaml":
        "preferences:\n  ledger:\n    repo_aliases:\n      WT-temp: middle\n      middle: Final Name\n",
    },
  }),
  origin("local/base.git", rx`"repo":"_Override"`, {
    env: () => ({
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "remote.origin.url",
      GIT_CONFIG_VALUE_0: "team/_Override.git",
    }),
  }),
  origin("local/actual.git", rx`"repo":"_Config"`, {
    env: (box) => ({ GIT_CONFIG: join(box.work, "custom") }),
    work: { custom: '[remote "origin"]\n  url = local/_Config.git\n' },
  }),
  origin("git@host:WT-self.git", rx`"repo":"WT-self"`, {
    home: { "assets.yaml": "preferences:\n  ledger:\n    repo_aliases:\n      WT-self: WT-self\n" },
  }),
  origin("local/valid.git", rx`"repo":"valid"`, {
    work: { "AGENTS.md": "## Orchestration\n\n- Repo-name: invalid name\n" },
  }),
  origin("ignored", rx`"repo":"\\u00c9quipe"`, {
    work: { "AGENTS.md": "## Orchestration\n\n- Repo-name: Équipe\n" },
  }),
  c("an explicit path retains its .git suffix", [[...revert, "--repo", "group/My Repo.git/"]], {
    has: rx`"repo":"My Repo.git"`,
  }),
  c("explicit Unicode path", [[...revert, "--repo", "group/Å/"]], { has: rx`"repo":"\\u00c5"` }),
  c("a broken gitfile falls back to cwd", [revert], {
    work: { ".git": "bad gitfile\n" },
    has: rx`"repo":"work"`,
  }),
  c("unreadable git configuration falls back to cwd", [revert], {
    setup(box) {
      checkout(box);
      chmodSync(join(box.work, ".git/config"), 0);
    },
    has: rx`"repo":"work"`,
  }),
  c(
    "a suspicious directory gives a note and an unknown repository",
    [[...revert, "--repo-dir", "t3-abcdef"]],
    {
      setup(box) {
        mkdirSync(join(box.work, "t3-abcdef"));
      },
      has: rx`"repo":"unknown"`,
    },
  ),
  c("a malformed local config falls back to cwd", [revert], {
    setup(box) {
      checkout(box);
      writeFileSync(join(box.work, ".git/config"), "[broken\n");
    },
    has: rx`"repo":"work"`,
  }),
]);
