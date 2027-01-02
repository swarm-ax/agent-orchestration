import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync, rmSync, symlinkSync, chmodSync } from "node:fs";
import { join } from "node:path";

import { runReviewRoundCommand } from "./review-round-cli.ts";

interface Fixture {
  repo: string;
  dir: string;
  tsLedger: string;
  assets: string;
  env: Record<string, string>;
}
export function checkMergeDeferrals(
  fx: Fixture,
  git: (...args: string[]) => string,
  args: string[],
  initial: string,
): void {
  let seed = initial;
  const rows = seed
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const [author, target, source] = rows;
  const calls = join(fx.dir, "calls");
  const failures: string[] = [];
  function check(name: string, argv = args, extra?: Record<string, unknown>) {
    const input = extra ? seed + JSON.stringify(extra) + "\n" : seed;
    writeFileSync(fx.tsLedger, input);
    const result = runReviewRoundCommand(argv.slice(1), { cwd: fx.repo, env: fx.env });
    if (
      result.status !== "defer" ||
      readFileSync(fx.tsLedger, "utf8") !== input ||
      existsSync(calls)
    )
      failures.push(name);
    rmSync(calls, { force: true });
  }
  const prefs = readFileSync(fx.assets, "utf8");
  for (const k of ["merge.test.driver", "filter.test.clean", "remote.origin.promisor"]) {
    git("config", k, k.endsWith("promisor") ? "true" : "false");
    for (const chain of [true, false]) {
      writeFileSync(fx.assets, prefs + "    chain_automatic_merges: " + String(chain) + "\n");
      check(k + String(chain));
    }
    git("config", "--unset", k);
  }
  writeFileSync(fx.assets, prefs);
  check("delta", args, { ...source, run_id: "delta", delta_from: source?.base });
  check("resolves", args, { ...source, run_id: "other", resolves: ["r1"] });
  check("conflict", args, { ...author, model: "other" });
  check("full target", args, { ...source, run_id: "full", base: target?.base, head: target?.head });
  const old = String(source?.head),
    base = String(target?.base),
    head = String(target?.head);
  for (const mode of ["delete", "executable", "symlink"]) {
    git("checkout", "--detach", old);
    const path = join(fx.repo, "app.ts");
    if (mode === "executable") chmodSync(path, 0o755);
    else {
      rmSync(path);
      if (mode === "symlink") symlinkSync("other.ts", path);
    }
    git("add", "app.ts");
    git("commit", "--amend", "--no-edit");
    const feature = git("rev-parse", "HEAD");
    git("merge", "--no-ff", "-m", "merge", base);
    const merged = git("rev-parse", "HEAD");
    const orig = seed;
    seed = seed.replaceAll(old, feature).replaceAll(head, merged);
    check(
      mode,
      args.map((x) => x.replaceAll(old, feature).replaceAll(head, merged)),
    );
    seed = orig;
    git("checkout", "feat");
  }
  writeFileSync(fx.tsLedger, seed);
  assert.deepEqual(failures, []);
}
