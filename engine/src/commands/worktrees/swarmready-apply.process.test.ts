// What the adapter deletes through a `swarmready` that only previews without
// `--apply` or `--mode auto`.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { retireWorktrees } from "./swarmready-adapter.ts";
import type { RetireRequest } from "./swarmready-call.ts";
import { answers, fakeHost, type FakeHost } from "./swarmready-fake.test.ts";

const PREVIEW_UNLESS_APPLIED = `tree="\${CALLS%/*}/linked"
answer() { printf '{"data":[{"path":"%s","branch":"topic","verdict":"%s","reason":"%s"}],"error":null}' "$tree" "$1" "$2"; }
case " $* " in
*" --apply "* | *" --mode auto "*)
  [ -d "$tree" ] || { printf '{"data":[],"error":null}'; exit; }
  git -C "\${CALLS%/*}/repo" worktree remove "$tree" && answer retired retired ;;
*) if [ -d "$tree" ]; then answer retire eligible; else printf '{"data":[],"error":null}'; fi ;;
esac`;

const AUTO = "preferences:\n  worktrees:\n    retire: auto\n";

function retire(host: FakeHost, request: Partial<RetireRequest>) {
  return retireWorktrees({
    repoDir: host.repo,
    assetsFile: host.assets,
    env: host.env,
    operation: "retire",
    mode: "manual",
    platform: "linux",
    ...request,
  });
}

const setup = (t: TestContext) => fakeHost(t, PREVIEW_UNLESS_APPLIED);
const mutating = (call: string) => call.includes(" --apply") || call.includes(" --mode auto");

for (const visibility of [undefined, "strict", "unknown", "same-uid-visible"])
  void test(`Linux process visibility for ${visibility ?? "an absent setting"}`, async (t) => {
    const host = fakeHost(t, answers([]));
    const config = join(host.top, "config", "swarmready");
    fs.mkdirSync(config, { recursive: true });
    fs.writeFileSync(
      join(config, "worktree.json"),
      JSON.stringify({ linuxProcessVisibility: visibility }),
      { mode: 0o600 },
    );
    assert.equal((await retire(host, { operation: "preview" })).ok, true);
    assert.equal((await retire(host, { path: host.tree })).ok, true);
    assert.equal((await retire(host, { path: host.tree, operation: "preview" })).ok, true);
    fs.writeFileSync(host.assets, AUTO);
    assert.equal((await retire(host, { mode: "auto" })).ok, true);

    const [preview = "", apply = "", inventory = "", auto = ""] = host.calls();
    assert.ok(preview.startsWith("worktree retire ") && !mutating(preview));
    assert.ok(apply.includes(`--path ${host.tree} --apply`));
    assert.ok(inventory.startsWith("worktree inventory "));
    assert.ok(auto.includes("--mode auto"));
    for (const args of [preview, apply])
      if (visibility === "same-uid-visible")
        assert.ok(args.includes("--process-visibility same-uid-visible"));
      else assert.ok(!args.includes("--process-visibility"));
    for (const args of [inventory, auto]) assert.ok(!args.includes("--process-visibility"));
    assert.ok(fs.existsSync(host.tree));
  });

void test("a preview passes no --apply and deletes nothing", async (t) => {
  const host = setup(t);
  for (const request of [{}, { path: host.tree }, { branch: "topic" }, { detached: true }]) {
    const report = await retire(host, { operation: "preview", ...request });
    assert.equal(report.retired, 0);
    assert.ok(fs.existsSync(host.tree));
  }
  assert.deepEqual(host.calls().filter(mutating), []);
});

void test("every explicit retirement passes --apply and deletes", async (t) => {
  const visible = "--process-visibility same-uid-visible";
  for (const platform of ["linux", "darwin"] as const)
    for (const selector of ["path", "branch", "none"] as const) {
      const host = setup(t);
      const request: Partial<RetireRequest> = { platform };
      if (selector === "path") request.path = host.tree;
      if (selector === "branch") request.branch = "topic";
      const report = await retire(host, request);
      assert.equal(report.retired, 1, `${platform} ${selector}`);
      assert.equal(fs.existsSync(host.tree), false);
      const applied = host.calls().filter(mutating);
      assert.equal(applied.length, 1);
      assert.ok(applied[0]?.includes(`--path ${host.tree} --apply`) === true, applied[0]);
      assert.equal(applied[0].includes(visible), platform === "darwin");
    }
});

void test("automatic retirement after a merge still deletes without --apply", async (t) => {
  const host = setup(t);
  fs.writeFileSync(host.assets, AUTO);
  const report = await retire(host, { mode: "auto", branch: "topic" });
  assert.equal(report.retired, 1);
  assert.equal(fs.existsSync(host.tree), false);
  const [first] = host.calls();
  assert.ok(first?.includes("--mode auto --branch topic") === true, first);
  assert.ok(!first.includes("--apply"), first);
});
