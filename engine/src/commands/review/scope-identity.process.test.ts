// Differential checks for receipt identity across ranges and fetch authorities.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

import { tree } from "../../slice-router/host-shape/tree.ts";
import { runScopeCommand } from "./scope-cli.ts";

const scripts = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");
const box = mkdtempSync(join(tmpdir(), "ao-scope-identity-"));
after(() => rmSync(box, { recursive: true, force: true }));
const home = join(box, "home");
mkdirSync(home);
const env = {
  PATH: process.env.PATH ?? "",
  HOME: home,
  XDG_STATE_HOME: join(home, "state"),
  AO_HOST_ID: "fixture",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "f",
  GIT_AUTHOR_EMAIL: "f@example.invalid",
  GIT_COMMITTER_NAME: "f",
  GIT_COMMITTER_EMAIL: "f@example.invalid",
};
const DRIVER = String.raw`
import contextlib, io, json, sys, uuid
sys.path.insert(0, sys.argv[1])
uuid.uuid4 = lambda: uuid.UUID(hex=sys.argv[3])
import orch
out = io.StringIO()
with contextlib.redirect_stdout(out):
    code = orch.main(json.loads(sys.argv[2]))
sys.stdout.write(json.dumps([code, out.getvalue()]))
`;

let count = 0;
function seeded(history: Row[]): string {
  const path = join(box, String(count++) + ".jsonl");
  writeFileSync(path, history.map((row) => JSON.stringify(row) + "\n").join(""));
  return path;
}
type Row = Record<string, unknown>;
const rows = (path: string): Row[] =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Row);

void test("scope distinguishes fetch authorities and preserves unknown-kind evidence byte for byte", () => {
  const dir = join(box, "identity", "widget");
  mkdirSync(dir, { recursive: true });
  const g = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
  g("init", "-q", "-b", "main", "--template=");
  const commit = (name: string) => {
    g("commit", "-q", "--allow-empty", "-m", name);
    return g("rev-parse", "HEAD");
  };
  mkdirSync(join(dir, ".agents"));
  writeFileSync(join(dir, ".agents/orchestration.md"), "- Repo-name: example\n");
  g("add", ".agents");
  const start = commit("base");
  const middle = commit("first");
  commit("head");
  const source = "forge.example/team/example";
  const ref = source + "#7";
  g("remote", "add", "origin", "git@forge.example:team/example.git");
  const compare = (label: string, history: Row[], from = start, full = false) => {
    const path = seeded(history);
    const before = readFileSync(path);
    const argv = [
      "--repo",
      dir,
      "--base",
      from,
      "--ref",
      label,
      "--ledger",
      path,
      "--now",
      "2026-12-01T00:00:00Z",
      "--author-role",
      "orchestrator",
      "--author",
      "claude:claude-opus-5-5@high",
      ...(full ? ["--full"] : []),
    ];
    const result = runScopeCommand(Object.freeze(argv), {
      cwd: box,
      env: { ...env, AO_ALLOW_PYTHON: "0" },
    });
    assert.equal(result.status, "handled", label + JSON.stringify(result));
    const actual = readFileSync(path);
    const written = rows(path).slice(history.length);
    writeFileSync(path, before);
    // Give Python the UUID already drawn by the native writer. Compare the entire file, including key order.
    const key = written[0]?.idempotency_key ?? "0".repeat(32);
    assert.ok(typeof key === "string");
    const py = spawnSync(
      "python3",
      ["-c", DRIVER, scripts, JSON.stringify(["scope", ...argv]), key],
      {
        cwd: box,
        env: { ...env, AO_ENGINE: "python" },
        encoding: "utf8",
      },
    );
    assert.equal(py.status, 0, py.stderr);
    assert.deepEqual([result.exitCode, result.stdout], JSON.parse(py.stdout), label);
    assert.equal(result.stderr, py.stderr);
    assert.equal(actual.toString(), readFileSync(path, "utf8"), label);
    return written;
  };
  const [first] = compare(ref, []);
  assert.ok(first);
  const old = { ...first, head: middle };
  const review = {
    ...old,
    event: "review-round",
    result: "clean",
    ref_shadow: [{ reader: "checkout", current: "same", shadow: "unresolved" }],
  };
  const [next] = compare(ref, [old, review]);
  assert.ok(next);
  compare(ref, [old, review, next], middle);
  compare(ref, [review], middle);
  compare(ref, [first]);
  compare(ref, [{ ...first, effort: "low" }]);
  compare(ref, [first, { ...first }]);
  compare(ref, [first, { ...first, ts: "2026-11-01T00:00:00+00:00" }]);
  compare(ref, [first, { ...first, ref_shadow: next.ref_shadow }]);
  compare(ref, [], start, true);
  compare(ref, [old], start, true);
  compare("#", [], start, true);
  compare("foo#", [], start, true);
  const gh = "github.com/team/example#7";
  g("remote", "set-url", "origin", "git@github.com:TEAM/EXAMPLE.git");
  const [github] = compare(gh, [first, review]);
  assert.ok(github);
  const alt = { ...github, ref: "team/example#7" };
  compare(gh, [alt, alt]);
  compare(gh, [alt, github]);
  compare(gh, [alt, { ...alt, effort: "low" }]);
  g("remote", "set-url", "origin", "ssh://git@ssh.github.com:443/TEAM/EXAMPLE.git");
  compare(gh, [first, review], middle);
  g("remote", "set-url", "origin", "https://gitlab.example.com/team/example.git");
  compare("gitlab.example.com/team/example#7", [first, review, github]);
  for (const row of [
    { ...first, event: "identity-correction" },
    { event: "identity-correction", ref: "unrelated", ref_identity: { item_id: "9" } },
    { ...first, ref: gh },
    {
      ...first,
      ref_identity: { ...(first.ref_identity as Row), proof: { fetch: "github.com/team/example" } },
    },
  ]) {
    const path = seeded([row]);
    const before = tree(box);
    const argv = Object.freeze([
      "--ref",
      "gitlab.example.com/team/example#7",
      "--base",
      start,
      "--ledger",
      path,
      "--author-role",
      "orchestrator",
      "--author",
      "claude:claude-opus-5-5@high",
    ]);
    assert.deepEqual(runScopeCommand(argv, { cwd: dir, env }), {
      status: "defer",
      reason: "scope receipt identity",
    });
    assert.deepEqual(tree(box), before);
  }
});
