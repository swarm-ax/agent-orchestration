// #618 L4a: review-round prepares outside the reviews lock, so what appears while it waits must
// end in a defer, and its lock wait must reach the call's meter apart from its own work.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test, type TestContext } from "node:test";

import { scratchRoot } from "../../tooling/scratch-root.ts";
import { dispatchSliceB } from "./entry.ts";
import { LockMeter, readRecords, recordCall } from "./record.ts";

const box = realpathSync(mkdtempSync(join(scratchRoot(), "rr-lock-")));
after(() => rmSync(box, { recursive: true, force: true }));

function sandbox(name: string) {
  const dir = join(box, name);
  mkdirSync(dir, { recursive: true });
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: dir,
    XDG_STATE_HOME: join(dir, "state"),
    AGENT_ORCHESTRATION_ASSETS: join(dir, "assets.yaml"),
    AO_HOST_ID: "host-l4a",
    AO_LEDGER_INDEX: "0",
    AO_LEDGER_CACHE: "0",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
  const ledger = join(dir, "ledger.jsonl");
  writeFileSync(join(dir, "assets.yaml"), "preferences:\n  runtime:\n    engine: ts\n");
  writeFileSync(join(dir, "AGENTS.md"), "## Orchestration\n- Repo-name: demo\n");
  writeFileSync(ledger, "");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env, stdio: "pipe" });
  git("init", "-q", "-b", "main", "--template=");
  git("add", "AGENTS.md");
  git("commit", "-qm", "base");
  git("commit", "-qm", "change", "--allow-empty");
  const sha = (rev: string) => String(git("rev-parse", rev)).trim();
  return { dir, env, ledger, range: ["--base", sha("HEAD~1"), "--head", sha("HEAD")] };
}

const SELF = ["--self", "--run-id", "s1"];
/** A reviewer turn over the sandbox's range, which also inspects the target. */
const RANGED = ["--run-id", "r1", "--result", "clean", "--evidence", "ev1"];

function review(sb: ReturnType<typeof sandbox>, lockMeter?: LockMeter, form = SELF, ref = "topic") {
  return dispatchSliceB(
    "review-round",
    [...form, "--ref", ref, "--repo-dir", sb.dir, "--ledger", sb.ledger],
    {
      cwd: sb.dir,
      route: {
        assets: { preferences: { runtime: { engine: "ts" } } },
        env: sb.env,
        nativeAvailable: false,
        nodeAvailable: true,
        ...(lockMeter ? { lockMeter } : {}),
      },
    },
  );
}

/** Holds the reviews lock of `ledger` until the first wait, on a clock only the waits move. */
function contend(t: TestContext, ledger: string, step: number, releaseAt: number) {
  const path = ledger + ".reviews.lock.sqlite";
  writeFileSync(path, "");
  chmodSync(path, 0o600);
  const db = new DatabaseSync(path);
  db.exec("BEGIN IMMEDIATE");
  let time = 0;
  let held = true;
  t.mock.method(performance, "now", () => time);
  t.mock.method(Atomics, "wait", () => {
    if (held && time >= releaseAt) {
      db.exec("ROLLBACK");
      held = false;
    }
    time += step;
    return "timed-out";
  });
  t.after(() => db.close());
}

const roundLine = (extra: string) =>
  `{"event":"review-round","repo":"demo","ref":"topic",${extra}}\n`;
const LINES = {
  "not-json": "not-json\n",
  // Python reads this one and `JSON.parse` does not.
  mark: '\uFEFF{"event":"usage"}\n',
  "non-object": "123\n",
  "duplicate-key": roundLine('"run_id":"d","run_id":"e"'),
  "cap-cycle": roundLine('"run_id":"c","cap_cycle":"c1"'),
};
const FORMS = { self: SELF, cap: ["--cap"], ranged: RANGED };

// The self-review and the ranged turn write through `recordReview`, `--cap` through `runCapLock`:
// each retries with a fresh admission, and whatever that admission defers on is a changed input.
for (const [name, path] of [
  ["not-json", "self"],
  ["not-json", "cap"],
  ["not-json", "ranged"],
  ["mark", "self"],
  ["mark", "cap"],
  ["mark", "ranged"],
  ["non-object", "self"],
  ["non-object", "cap"],
  ["non-object", "ranged"],
  ["duplicate-key", "cap"],
] as const) {
  void test(`one ${name} row landing during the ${path} lock wait defers`, (t) => {
    const sb = sandbox(`${name}-${path}`);
    contend(t, sb.ledger, 1000, 0);
    const wait = Atomics.wait;
    let appended = false;
    t.mock.method(Atomics, "wait", (...args: Parameters<typeof Atomics.wait>) => {
      if (!appended) fs.appendFileSync(sb.ledger, LINES[name]);
      appended = true;
      return wait(...args);
    });
    assert.deepEqual(
      review(sb, undefined, [...FORMS[path], ...(path === "ranged" ? sb.range : [])]),
      {
        status: "defer",
        reason: "review inputs changed",
      },
    );
    assert.equal(readFileSync(sb.ledger, "utf8"), LINES[name]);
  });
}

for (const path of ["self", "cap", "ranged"] as const) {
  void test(`a local plan landing on the range during the ${path} lock wait defers`, (t) => {
    const sb = sandbox(`plan-${path}`);
    const [, base, , head] = sb.range;
    const plan = { repo: "demo", ref: "plan-x", base, head, run_id: "p1" };
    const rows = ["implementation", "review-round"]
      .map((event) => JSON.stringify({ ...plan, event }) + "\n")
      .join("");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: sb.dir, env: sb.env });
    git("remote", "add", "origin", "https://github.com/acme/demo.git");
    git("update-ref", "refs/remotes/origin/main", String(base));
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    contend(t, sb.ledger, 1000, 0);
    const wait = Atomics.wait;
    let appended = false;
    t.mock.method(Atomics, "wait", (...args: Parameters<typeof Atomics.wait>) => {
      if (!appended) fs.appendFileSync(sb.ledger, rows);
      appended = true;
      return wait(...args);
    });
    const form = [...FORMS[path], ...(path === "ranged" ? sb.range : [])];
    assert.deepEqual(review(sb, undefined, form, "github.com/acme/demo#7"), {
      status: "defer",
      reason: "review inputs changed",
    });
    assert.equal(readFileSync(sb.ledger, "utf8"), rows);
  });
}

void test("one cap-cycle row landing during the cap lock wait is counted natively", (t) => {
  const sb = sandbox("cap-cycle-cap");
  contend(t, sb.ledger, 1000, 0);
  const wait = Atomics.wait;
  let appended = false;
  t.mock.method(Atomics, "wait", (...args: Parameters<typeof Atomics.wait>) => {
    if (!appended) fs.appendFileSync(sb.ledger, LINES["cap-cycle"]);
    appended = true;
    return wait(...args);
  });
  const res = review(sb, undefined, FORMS.cap);
  assert.equal(res.status, "handled");
  assert.equal(res.exitCode, 3);
  assert.ok(res.stdout.startsWith("action: review cap has not been reached (1/3);"), res.stdout);
  assert.equal(readFileSync(sb.ledger, "utf8"), LINES["cap-cycle"]);
});

void test("one malformed adjudicated row landing during the cap lock wait fails closed natively", (t) => {
  const sb = sandbox("adjudicated-cap");
  const line = roundLine('"run_id":"a","adjudication_ids":["a1"]');
  contend(t, sb.ledger, 1000, 0);
  const wait = Atomics.wait;
  let appended = false;
  t.mock.method(Atomics, "wait", (...args: Parameters<typeof Atomics.wait>) => {
    if (!appended) fs.appendFileSync(sb.ledger, line);
    appended = true;
    return wait(...args);
  });
  assert.deepEqual(review(sb, undefined, FORMS.cap), {
    status: "handled",
    exitCode: 1,
    stderr: "",
    stdout: "action: restore the original review items and rerun land-check\n",
  });
  assert.equal(readFileSync(sb.ledger, "utf8"), line);
});

void test("review-round meters its lock wait apart from its own work", (t) => {
  const sb = sandbox("meter");
  contend(t, sb.ledger, 1000, 4000);
  const meter = new LockMeter();
  assert.equal(review(sb, meter).status, "handled");
  assert.equal(meter.waitMs, 5000);
  recordCall(sb.env, ["review-round", "--self"], Date.now() - 9000, { exit: 0 }, meter);
  const [row] = readRecords(sb.env).records;
  assert.equal(row?.lock_wait_ms, 5000);
  assert.ok(row.ms - row.lock_wait_ms >= 4000, JSON.stringify(row));
});

void test("review-round meters the wait of a lock it gave up on", (t) => {
  const sb = sandbox("meter-timeout");
  contend(t, sb.ledger, 1000, Infinity);
  const meter = new LockMeter();
  const result = review(sb, meter);
  assert.equal(result.status === "handled" && result.exitCode, 1, JSON.stringify(result));
  assert.equal(meter.waitMs, 30_000);
  assert.equal(readFileSync(sb.ledger, "utf8"), "");
});
