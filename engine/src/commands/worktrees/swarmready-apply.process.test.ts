// What the adapter deletes through a `swarmready` that only previews without
// `--apply` or `--mode auto`.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { eligible, row, run } from "./swarmready-adapter-fixture.process.test.ts";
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

void test("a filtered preview never calls a mutating retire", async (t) => {
  const topic = row("/w/a", { branch: "topic" });
  const listing = [topic, row("/w/b")];
  for (const [request, shape] of [
    [{ path: "/w/a" }, "retire --path /w/a"],
    [{ path: "/w/a", platform: "darwin" as const }, "inventory --path /w/a"],
    [{ branch: "topic" }, "inventory"],
    [{ platform: "darwin" as const }, "inventory"],
  ] as const) {
    const rows = "path" in request ? [topic] : listing;
    const { report, shapes } = await run(t, { ...request, operation: "preview" }, [rows]);
    assert.deepEqual(shapes, [shape]);
    if ("branch" in request)
      assert.deepEqual(
        report.rows.map((r) => r.path),
        ["/w/a"],
      );
  }
  const { shapes } = await run(t, { operation: "preview", detached: true }, [listing]);
  assert.deepEqual(shapes, ["retire --detached"]);
});

for (const visibility of [undefined, "strict", "unknown", "same-uid-visible"])
  void test(`Linux process visibility for ${visibility ?? "an absent setting"}`, async (t) => {
    const path = "/w/a";
    const host = fakeHost(t, answers([eligible(path)]));
    const config = join(host.top, "config", "swarmready");
    fs.mkdirSync(config, { recursive: true });
    fs.writeFileSync(
      join(config, "worktree.json"),
      JSON.stringify({ linuxProcessVisibility: visibility }),
      { mode: 0o600 },
    );
    assert.equal((await retire(host, { operation: "preview" })).ok, true);
    assert.equal((await retire(host, { path })).ok, true);
    assert.equal((await retire(host, { path, operation: "preview" })).ok, true);
    fs.writeFileSync(host.assets, AUTO);
    assert.equal((await retire(host, { mode: "auto" })).ok, true);

    const [preview = "", apply = "", scoped = "", auto = ""] = host.calls();
    assert.ok(preview.startsWith("worktree retire ") && !mutating(preview));
    assert.ok(apply.includes(`--path ${path} --apply`));
    assert.ok(scoped.startsWith("worktree retire ") && !mutating(scoped));
    assert.ok(auto.includes("--mode auto"));
    for (const args of [preview, apply, scoped])
      if (visibility === "same-uid-visible")
        assert.ok(args.includes("--process-visibility same-uid-visible"));
      else assert.ok(!args.includes("--process-visibility"));
    assert.ok(!auto.includes("--process-visibility"));
    assert.ok(fs.existsSync(host.tree));
  });

// The fake recognizes one matching rule from the private config. An overlapping mount
// with a different identity, an unreadable runtime, or an absent checkout cannot pass.
const TRUSTED_MOUNT = { source: "/", destination: "/host", readOnly: true, name: "monitor" };
const MOUNT_PREVIEW = `
operation=$2
shift 2
tree="\${CALLS%/*}/linked"
config=
target=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --apply|--mode) exit 2 ;;
    --path) target=$2; shift ;;
    --user-config) config=$2; shift ;;
  esac
  shift
done
if [ -n "$target" ] && [ "$target" != "$tree" ]; then
  printf '{"data":[{"path":"%s","verdict":"keep","reason":"registration-missing","next":"git -C %s/repo worktree list --porcelain"}],"error":null}' "$target" "\${CALLS%/*}"
  exit
fi
verdict=keep
reason=container-mount
if [ "$RUNTIME" = denied ]; then
  reason=unknown-checkout-process
elif [ "$RUNTIME" = monitor ] && [ "$operation" = retire ] &&
     [ -n "$config" ] && grep -Fq '${JSON.stringify(TRUSTED_MOUNT)}' "$config"; then
  verdict=retire
  reason=eligible
fi
printf '{"data":[{"path":"%s","verdict":"%s","reason":"%s"}],"error":null}' "$tree" "$verdict" "$reason"
`;

void test("Linux path and bulk previews honor an exact trusted mount rule and keep unknowns", async (t) => {
  const host = fakeHost(t, MOUNT_PREVIEW);
  const config = join(host.top, "config", "swarmready");
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(
    join(config, "worktree.json"),
    JSON.stringify({ containerMountAllowlist: [TRUSTED_MOUNT] }),
    { mode: 0o600 },
  );
  fs.writeFileSync(host.assets, AUTO);
  for (const [runtime, verdict, reason] of [
    ["monitor", "retire", "eligible"],
    ["other", "keep", "container-mount"],
    ["denied", "keep", "unknown-checkout-process"],
  ] as const) {
    host.env.RUNTIME = runtime;
    for (const request of [{}, { path: host.tree }]) {
      const report = await retire(host, { ...request, operation: "preview", mode: "auto" });
      assert.equal(report.ok, true, report.line);
      assert.deepEqual(report.rows, [{ path: host.tree, verdict, reason }]);
      assert.equal(report.retired, 0);
    }
  }
  assert.ok(fs.existsSync(host.tree));
  assert.deepEqual(host.calls().filter(mutating), []);
});

void test("Linux path preview reports a missing registration as a failed lookup", async (t) => {
  const host = fakeHost(t, MOUNT_PREVIEW);
  const unregistered = join(host.top, "unregistered");
  const subdirectory = join(host.tree, "subdirectory");
  fs.mkdirSync(unregistered);
  fs.mkdirSync(subdirectory);
  for (const path of [join(host.top, "missing"), unregistered, subdirectory]) {
    const report = await retire(host, { operation: "preview", path });
    assert.equal(report.ok, false, path);
    assert.deepEqual(report.rows, []);
    assert.equal(
      report.line,
      `action: worktrees could not be retired (registration-missing: --path must match a registered worktree in --repo-dir. Next: git -C ${host.repo} worktree list --porcelain); orch removes nothing itself; check git worktree list, then rerun`,
    );
  }
  assert.deepEqual(host.calls().filter(mutating), []);
});

void test("a scoped preview fails when Swarmready gives no verdict for the requested checkout", async (t) => {
  const path = "/w/a";
  const preference = {
    verdict: "keep",
    reason: "unknown-retirement-preference",
    message: "invalid containers preference",
    next: "swarmready help worktree",
  };
  for (const [rows, expected] of [
    [
      [preference],
      "unknown-retirement-preference: invalid containers preference. Next: swarmready help worktree",
    ],
    [[row(path), preference], "Next: swarmready help worktree"],
    [[row("/w/ab", { next: "git worktree list" })], "Next: git worktree list"],
    [[], "Next: git -C "],
  ] as const) {
    const { report } = await run(t, { operation: "preview", path }, [[...rows]]);
    assert.equal(report.ok, false, JSON.stringify(rows));
    assert.deepEqual(report.rows, []);
    assert.ok((report.line ?? "").startsWith("action: "), report.line);
    assert.ok((report.line ?? "").includes(expected), report.line);
  }
});

void test("a checkout keep remains visible when inspection or policy is incomplete", async (t) => {
  const path = "/w/a";
  for (const reason of [
    "inspection-timeout",
    "inspection-incomplete",
    "unverified-policy",
    "stat-timeout",
  ]) {
    const kept = row(path, { reason });
    const { report } = await run(t, { operation: "preview", path }, [[kept]]);
    assert.equal(report.ok, true, report.line);
    assert.deepEqual(report.rows, [kept]);
    assert.equal(report.retired, 0);
  }
});

void test("a scoped preview shows only the matching keep beside an error", async (t) => {
  const path = "/w/a";
  const error = { message: "inspection failed", nextAction: "git worktree list" };
  const kept = row(path, { reason: "inspection-timeout" });
  for (const [reported, expected] of [
    [kept, kept],
    [
      { ...eligible(path), next: "swarmready worktree retire --apply" },
      row(path, { reason: "inspection-incomplete" }),
    ],
  ] as const) {
    const body = JSON.stringify({ data: [row("/w/other"), reported], error });
    const { report, repo } = await run(t, { operation: "preview", path }, [{ status: 1, body }]);
    const safe =
      reported.verdict === "keep"
        ? expected
        : { ...expected, next: `git -C ${repo} worktree list --porcelain` };
    assert.deepEqual(report.rows, [safe]);
    assert.equal(report.failed, true);
    assert.equal(report.retired, 0);
    assert.equal(report.line, "action: inspection failed Next: git worktree list");
  }
});

void test("the requested registration failure takes precedence over an ownership error", async (t) => {
  const path = "/w/missing";
  const next = "git worktree list --porcelain";
  const failure = {
    message: "ownership check failed",
    nextAction: "orch worktrees ownership --json",
  };
  for (const reported of [path, "/w/unrelated"]) {
    const body = JSON.stringify({
      data: [
        row("/w/a", { reason: "unknown-orchestration-owner" }),
        row(reported, { reason: "registration-missing", next }),
      ],
      error: failure,
    });
    const { report } = await run(t, { operation: "preview", path }, [{ status: 1, body }]);
    assert.equal(report.ok, false);
    assert.deepEqual(report.rows, []);
    if (reported === path) {
      assert.equal(report.failed, true);
      assert.equal(report.line, `action: registration-missing. Run ${next}`);
    } else {
      assert.ok((report.line ?? "").includes(failure.message), report.line);
    }
  }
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

void test("a scoped preview accepts the canonical path of a checkout alias", async (t) => {
  const host = setup(t);
  const path = join(host.top, "alias");
  fs.symlinkSync(host.tree, path);
  const report = await retire(host, { operation: "preview", path });
  assert.equal(report.ok, true, report.line);
  assert.deepEqual(
    report.rows.map((r) => r.path),
    [host.tree],
  );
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
