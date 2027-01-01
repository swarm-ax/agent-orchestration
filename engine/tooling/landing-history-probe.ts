// From engine/: node tooling/landing-history-probe.ts PRIVATE.json BASE_ENGINE OBJECTS
// Or run with --controls BASE_ENGINE for synthetic identity, diff and partial-clone controls, and
// with --replay-controls BASE_ENGINE for the histories that Git has to replay.
// PRIVATE.json is an ordered array of histories (arrays of review-round ledger
// rows, oldest first). Supply a disposable copy and the repository's Git object
// directory. Use a fresh private copy of every object store without hard links.
// Freeze outside writers and point all alternates at the copies. Compare once.
// Never retry flagged histories in place: an extra object can already exist on retry.
// Only aggregate counts and one-based history positions leave here.
// This is a normalized range comparison. Set event to review-round, repo to
// demo and ref to github.com/org/demo#7 to match the disposable checkout.
// Default missing or null dirty to false and evidence to ["diff-ok"]. Keep
// non-null base, head, result, finding_classes, delta_from, resolves, run_id,
// role, ts, model and family. Drop everything else, including cap_decision,
// implementer, author_family, scope, old_base, old_head and unexecuted, to
// isolate range matching from historical caps, identity and scope checks.
// Coverage claims apply only to this projection.
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";

import { landCheckCmd } from "../src/commands/landing/entry-p9b.ts";
import {
  git,
  makeRepoFixture,
  runPy,
} from "../src/commands/landing/node-compositor-fixture.test.ts";
import { spawnUtf8Exec, type Exec } from "../src/core/entry.ts";
import { controls, partial, replays } from "./landing-history-controls.ts";
import { changes, inventory } from "./landing-history-effects.ts";

const [input, baseEngine, objects = ""] = process.argv.slice(2);
const replaying = input === "--replay-controls";
const isolated = input === "--controls";
const synthetic = isolated || replaying;
if ((!synthetic && !objects) || baseEngine === undefined || input === undefined)
  throw Error("Supply PRIVATE.json BASE_ENGINE OBJECTS");
const previous = (await import(resolve(baseEngine, "src/commands/landing/entry-p9b.ts"))) as {
  landCheckCmd: typeof landCheckCmd;
};
type Row = Record<string, unknown>;
function readCopy(path: string): Row[][] {
  try {
    const rows: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (Array.isArray(rows) && rows.every(Array.isArray)) return rows as Row[][];
  } catch {
    // Parser errors can contain input text.
  }
  throw Error("Supply a readable JSON array of review histories");
}

const ref = "github.com/org/demo#7";
const copy = synthetic ? [] : readCopy(input);
if (!synthetic && !copy.length) throw Error("Supply at least one history");
const fx = makeRepoFixture(
  `## Orchestration\n- Repo-name: demo\n- Land: squash merge\n- Review-options: {"max_rounds":20,"chain_automatic_merges":${!replaying}}\n`,
);
const configs = new Map<Row[], string>();
const histories = replaying ? replays(fx, ref, configs) : isolated ? controls(fx, ref) : copy;
const { dir, repo, assets } = fx;
const env = { ...fx.env, PATH: dir + ":" + fx.env["PATH"] };
const ledger = dir + "/ledger.jsonl",
  receipt = dir + "/receipt",
  forge = dir + "/forge";
const args = [
  "--target",
  ref,
  "--ref",
  ref,
  "--repo-dir",
  repo,
  "--risk",
  "low",
  "--forge-state",
  forge,
  "--ledger",
  ledger,
  "--assets",
  assets,
  "--write-receipt",
  receipt,
];

// Isolate range evidence. Historical cap decisions would bypass the matcher.
function review(row: Row) {
  const result: Row = {
    event: "review-round",
    repo: "demo",
    ref,
    dirty: row.dirty ?? false,
    evidence: row.evidence ?? ["diff-ok"],
  };
  for (const key of [
    "base",
    "head",
    "result",
    "finding_classes",
    "delta_from",
    "resolves",
    "run_id",
    "role",
    "ts",
    "model",
    "family",
  ])
    if (row[key] !== null && row[key] !== undefined) result[key] = row[key];
  return result;
}

const shared = [dir + "/home", dir + "/state", dir + "/origin.git"];
if (!synthetic) shared.push(resolve(objects));
function run(before: string, cmd?: typeof landCheckCmd, retry = false) {
  const log = dir + "/invocations";
  rmSync(log, { force: true });
  for (const file of readdirSync(dir))
    if ((!retry && file.startsWith("ledger.jsonl.")) || file === "receipt")
      rmSync(dir + "/" + file, { recursive: true, force: true });
  writeFileSync(ledger, before);
  const calls: string[] = [],
    writes: string[] = [];
  const initial = inventory(repo, shared);
  const stores = new Set<string>();
  const effects = { git: 0, replayCalls: 0, lockFiles: 0, events: 0, receipts: 0 };
  const exec: Exec = (request) => {
    if (request.file === "git") {
      const store = request.env["GIT_OBJECT_DIRECTORY"];
      if (store !== undefined) stores.add(store);
      calls.push(JSON.stringify(request.args));
      effects.git++;
    }
    if (request.args.includes("merge-tree") || request.args.includes("--remerge-diff")) {
      effects.replayCalls++;
      // Keep the signature guard in the ordered trace above. It does not change
      // the replay inputs or count as an extra object-producing command.
      writes.push(JSON.stringify(request.args.filter((arg) => arg !== "--no-show-signature")));
    }
    return spawnUtf8Exec(request);
  };
  const answer = cmd
    ? cmd(args, { cwd: repo, env, exec })
    : { status: "handled" as const, ...runPy(args, repo, env) };
  const after = readFileSync(ledger, "utf8");
  if (!after.startsWith(before)) throw Error("Ledger prefix changed");
  const events = after
    .slice(before.length)
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const { ts: _ts, idempotency_key: _key, ...event } = JSON.parse(line) as Row;
      return event;
    });
  const saved: unknown = existsSync(receipt) ? JSON.parse(readFileSync(receipt, "utf8")) : null;
  effects.events = events.length;
  effects.receipts = Number(saved !== null);
  const locks = readdirSync(dir)
    .filter((name) => name.startsWith("ledger.jsonl.") && name.includes("lock"))
    .sort();
  effects.lockFiles = locks.length;
  const final = inventory(repo, shared, initial);
  return {
    external: existsSync(log) ? readFileSync(log, "utf8") : "",
    answer,
    events,
    saved,
    effects,
    calls,
    writes,
    locks,
    ...changes(initial, final),
    leaked: [...stores].some((store) => existsSync(store)),
  };
}

const stats = () => ({
  native: 0,
  defer: 0,
  afterReplay: [] as number[],
  differences: [] as number[],
  effectDifferences: [] as number[],
  effects: {} as Record<string, number>,
});
const report = {
  histories: histories.length,
  base: stats(),
  head: stats(),
  orderedGitChanges: [] as number[],
  extraEffects: [] as number[],
  lockChanges: [] as number[],
  looseChanges: [] as number[],
  packChanges: [] as number[],
  writeChanges: [] as number[],
  lost: [] as number[],
  gained: [] as number[],
  changed: [] as number[],
};
function count(
  side: ReturnType<typeof stats>,
  result: ReturnType<typeof run>,
  oracle: ReturnType<typeof run> | undefined,
  index: number,
) {
  const { answer, events, saved, effects } = result;
  for (const [key, n] of Object.entries(effects)) side.effects[key] = (side.effects[key] ?? 0) + n;
  if (answer.status === "defer") {
    if (effects.replayCalls) side.afterReplay.push(index);
    else side.defer++;
    if (events.length || saved !== null || effects.lockFiles) side.effectDifferences.push(index);
    return false;
  }
  if (oracle === undefined) throw Error("Missing native oracle");
  side.native++;
  if (!equal(answer, oracle.answer)) side.differences.push(index);
  if (!equal(events, oracle.events) || !equal(saved, oracle.saved))
    side.effectDifferences.push(index);
  return true;
}

let position = 0;
try {
  if (!synthetic) writeFileSync(repo + "/.git/objects/info/alternates", resolve(objects) + "\n");
  // Pin policy discovery to the fixture in both engines. The original Git
  // objects still supply every range, diff, ancestry check and replay.
  const policy = git(repo, ["ls-tree", fx.base, "--", "AGENTS.md"]);
  writeFileSync(
    dir + "/git",
    `#!/bin/sh
case " $* " in
  *" diff "*) if test -f "\${0%/*}/fail-diff"; then exit 128; fi;;
  *" ls-tree -z "*" -- .agents AGENTS.md ") printf '%s\\0' '${policy}'; exit 0;;
  *" log -G Repo-name "*" -- .agents/orchestration.md AGENTS.md ") exit 0;;
esac
PATH="\${PATH#*:}" exec git "$@"
`,
    { mode: 0o700 },
  );
  for (const [i, rows] of histories.entries()) {
    position = i + 1;
    const config = configs.get(rows);
    if (replaying) {
      writeFileSync(dir + "/home/.gitconfig", config ?? "");
      writeFileSync(
        repo + "/.git/info/attributes",
        config !== undefined ? "a.bin filter=lfs\nd.lock merge=npm\n" : "",
      );
    }
    if (synthetic && position > histories.length - 2)
      partial(fx, position === histories.length - 1);
    const { base, head } = rows.at(-1) ?? {};
    if (
      typeof base !== "string" ||
      typeof head !== "string" ||
      ![base, head].every((sha) => /^[a-f0-9]{40}$/u.test(sha))
    )
      throw Error("Supply full commit IDs at history " + (i + 1));
    git(repo, ["update-ref", "--no-deref", "HEAD", head]);
    git(repo, ["update-ref", "refs/remotes/origin/main", base]);
    writeFileSync(
      forge,
      JSON.stringify({
        repo: "github.com/org/demo",
        target: ref,
        base,
        head,
        base_ref: "main",
        draft: false,
        merge_queue: false,
      }),
    );
    const before = rows.map((row) => JSON.stringify(synthetic ? row : review(row)) + "\n").join("");
    if (isolated && position === 6) writeFileSync(dir + "/fail-diff", "");
    if (isolated && position === 7) rmSync(dir + "/fail-diff");
    const paired = (cmd: typeof landCheckCmd) => {
      const first = run(before, cmd);
      if (config !== undefined && first.saved !== null) {
        const again = run(before, cmd, true);
        if (!equal(first, again)) throw Error("second attempt changed");
      }
      return first;
    };
    const a = paired(previous.landCheckCmd),
      b = paired(landCheckCmd),
      py = a.answer.status === "handled" || b.answer.status === "handled" ? run(before) : undefined;
    if (
      py !== undefined &&
      (py.answer.status !== "handled" || ![0, 3].includes(py.answer.exitCode))
    )
      throw Error("Check Python oracle at history " + (i + 1));
    if (
      isolated &&
      position === 6 &&
      [a, b].some((side) => !side.calls.some((call) => call.includes('"diff"')))
    )
      throw Error("Expected both engines to encounter the failed diff");
    const was = count(report.base, a, py, i + 1),
      now = count(report.head, b, py, i + 1);
    if (!equal(a.calls, b.calls)) report.orderedGitChanges.push(position);
    if (!equal(a.locks, b.locks)) report.lockChanges.push(position);
    if (a.external !== b.external || a.checkout || b.checkout || a.leaked || b.leaked)
      report.extraEffects.push(position);
    if (a.loose || b.loose) report.looseChanges.push(position);
    if (a.packed || b.packed) report.packChanges.push(position);
    if (!equal(a.events, b.events) || !equal(a.saved, b.saved)) report.writeChanges.push(position);
    let cursor = 0;
    for (const call of b.writes) {
      const match = a.writes.indexOf(call, cursor);
      if (match < 0) {
        report.extraEffects.push(position);
        break;
      }
      cursor = match + 1;
    }
    if (was && !now) report.lost.push(i + 1);
    if (!was && now) report.gained.push(i + 1);
    if (was && now && !equal(a.answer, b.answer)) report.changed.push(i + 1);
    if ((i + 1) % 25 === 0) console.error("Compared", i + 1);
  }
  console.log(JSON.stringify(report));
  if (replaying && report.base.effects.replayCalls === 0) throw Error("Expected replays");
  // Both engines never fetch, so a partial clone may differ from Python in the same way.
  const fresh = (key: "afterReplay" | "differences" | "effectDifferences") =>
    report.head[key].filter((at) => !report.base[key].includes(at));
  if (
    [
      report.lost,
      report.gained,
      report.changed,
      report.extraEffects,
      report.looseChanges,
      report.packChanges,
      report.lockChanges,
      report.writeChanges,
      fresh("afterReplay"),
      fresh("differences"),
      fresh("effectDifferences"),
    ].some((list) => list.length)
  )
    process.exitCode = 1;
} catch {
  throw Error(
    "Check the review rows, Git objects and Python oracle at history " + String(position),
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}
