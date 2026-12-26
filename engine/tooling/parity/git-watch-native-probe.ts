import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

import { createReadJournal, watchPlainGit } from "../../src/commands/review/entry-e1.ts";
import { runGit, spawnTextExec } from "../../src/core/entry.ts";

const root = process.argv[2] ?? "";
const home = join(root, "home");
const repo = join(root, "repo");
mkdirSync(home);
const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1" };
const init = runGit(spawnTextExec, ["init", "-q", "-b", "main", repo], { cwd: root, env });
if (init.code !== 0) throw new Error(init.text);

const stable = createReadJournal();
const changed = createReadJournal();
let calls = 0;
let setup = true;
for (const journal of [stable, changed]) {
  watchPlainGit(journal, repo, env, {
    mode: "refs",
    exec(request) {
      calls++;
      if (!setup) throw new Error("Git oracle called during verification");
      return spawnTextExec(request);
    },
  });
}
setup = false;
const verified = stable.verify();
writeFileSync(join(repo, ".git", "refs", "heads", "main"), "1".repeat(40) + "\n");
console.log(verified && !changed.verify() && calls === 4);
