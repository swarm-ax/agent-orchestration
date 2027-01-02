import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  statSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";

import { tree } from "../../src/slice-router/host-shape/tree.ts";
import {
  launch,
  prepareHost,
  pythonOracle,
  setUp,
  stageBinary,
  unwrapped,
  type Engine,
  type Wrap,
} from "./must-native-host.ts";

/**
 * Known R4 exception until PR 5b: Python runs every keyed call of the binary. Both engines must share
 * one lock while Python writes receipts, and scriptc cannot pass the locked descriptor to flock(1).
 * PR 5b makes the SQLite store (src/idempotency-sqlite.ts) the only one and removes this list.
 */
export const KEYED_PYTHON: readonly string[][] = [
  ["log", "--event", "friction", "--ref", "item-7", "--note", "one line"],
  ["item", "harvest", "item-7", "--state", "in progress"],
  ["operator-turn", "acquire", "--resource", "r", "--owner", "o", "--operation", "x"],
].map((args) => [...args, "--idempotency-key", "k"]);
const REASON =
  "keyed calls stay Python's until PR 5b (#618): one lock must cover both writers, and scriptc cannot pass its descriptor to flock(1)";

/** Lines naming each keyed call that did not reach Python silently, with the host unchanged. */
export function keyedStaysPython(binary: string, wrap: Wrap = unwrapped): string[] {
  const { root, env } = setUp(wrap);
  try {
    const host = prepareHost(root, env.PATH);
    const native = wrap(stageBinary(binary, root), root);
    return KEYED_PYTHON.flatMap((args) => {
      const { run, changed } = host(native, args, env, { fallback: true });
      const { code, stdout, stderr } = run.outcome;
      if (code === 97 && !changed && stdout === "" && stderr === "") return [];
      return [
        `${args.join(" ")}: exit ${code}, not a silent fall to Python (exit 97) with the host unchanged; ${REASON}; if the binary now owns the receipts, remove the row from KEYED_PYTHON`,
      ];
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const HOLD_MS = 500;
const WAIT_MS = 20_000;
type Reply = { code: number | null; stdout: string; stderr: string };
type Box = Record<string, string>;

/** Whether the process, or one it started, has `file` open. Linux only, as `flock` is. */
function holds(pid: number, file: string): boolean {
  try {
    const dir = `/proc/${pid}/fd`;
    if (readdirSync(dir).some((fd) => readlinkSync(join(dir, fd)) === file)) return true;
    const children = readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8");
    return children.split(" ").some((child) => child !== "" && holds(Number(child), file));
  } catch {
    // A descriptor or process that went away while it was listed.
    return false;
  }
}

/** False when the process exits, or the deadline passes, before it reaches the lock. */
async function reaches(child: ReturnType<typeof spawn>, file: string): Promise<boolean> {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
    if (child.pid !== undefined && holds(child.pid, file)) return true;
    await sleep(10);
  }
  return false;
}

/** Takes `lock` in another process; `cat` keeps it until the returned child's input closes. */
async function held(lock: string, env: Record<string, string>) {
  const holder = spawn("/usr/bin/flock", [lock, "sh", "-c", "echo held; exec cat"], {
    env,
    timeout: 4 * WAIT_MS,
  });
  await new Promise<void>((resolve, reject) => {
    holder.stdout.once("data", () => resolve());
    holder.once("error", reject);
    holder.once("close", (code) => reject(new Error(`flock exited ${code} without the lock`)));
  });
  return holder;
}

function started(engine: Engine, args: string[], cwd: string, env: Record<string, string>) {
  const child = spawn(engine.file, [...engine.lead, ...args], { cwd, env, timeout: 30_000 });
  const reply: Reply = { code: null, stdout: "", stderr: "" };
  child.stdout.on("data", (part) => (reply.stdout += String(part)));
  child.stderr.on("data", (part) => (reply.stderr += String(part)));
  child.stdin.end();
  const done = new Promise<Reply>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve({ ...reply, code }));
  });
  return { child, done };
}

/** Everything written but the lock files and sweep stamp, whose mode follows whoever made them. */
const state = (files: Box): string =>
  JSON.stringify(Object.entries(files).filter(([name]) => !/\/(?:lock-|\.sweep)/u.test(name)));

/** Lines per file, without the store's sweep stamp and temporaries: what a second effect grows. */
const lines = (files: Box): string =>
  JSON.stringify(
    Object.entries(files)
      .filter(([name]) => !/\.sweep|\/\.orch-/u.test(name))
      .map(([name, text]) => [name, text.split("\n").length])
      .toSorted(([a], [b]) => String(a).localeCompare(String(b))),
  );

type Side = { name: string; engine: Engine; env: Record<string, string> };
type Bench = {
  node: Side;
  python: Side;
  cwd: string;
  box: string;
  store: string;
  reset: () => void;
};
type Effect = { answer: string; effect: string };

/** One key in both orders: the second engine must replay the first run and write nothing. */
function inTurn(bench: Bench, args: string[], problems: string[]): Effect {
  const { node, python, cwd, box } = bench;
  const label = args.join(" ");
  const called = (side: Side): Reply => {
    const done = launch(side.engine, args, cwd, side.env);
    return { code: done.status, stdout: done.stdout, stderr: done.stderr };
  };
  const fresh: Effect[] = [];
  for (const [first, second] of [
    [node, python],
    [python, node],
  ] as const) {
    bench.reset();
    const before = lines(tree(box));
    // Not `reset`, which restores the fixture: the second call must find the first's receipt.
    const one = called(first);
    const after = tree(box);
    const two = called(second);
    const answer = JSON.stringify(one);
    fresh.push({ answer, effect: lines(after) });
    if (lines(after) === before)
      problems.push(`${label}: ${first.name} wrote no receipt or effect (exit ${one.code})`);
    if (JSON.stringify(two) !== answer || state(tree(box)) !== state(after))
      problems.push(
        `${label}: ${second.name} did not replay ${first.name}'s receipt without writing: ${answer} then ${JSON.stringify(two)}`,
      );
  }
  const [own = { answer: "", effect: "" }, oracle = own] = fresh;
  if (own.answer !== oracle.answer || own.effect !== oracle.effect)
    problems.push(
      `${label}: the bundle's first run differs from Python's: ${own.answer} then ${oracle.answer}`,
    );
  return oracle;
}

/** Both engines at once behind the held lock: neither goes on, then they leave one effect. */
async function atOnce(
  bench: Bench,
  args: string[],
  single: Effect,
  problems: string[],
): Promise<void> {
  const { node, python, cwd, box, store } = bench;
  const label = args.join(" ");
  bench.reset();
  mkdirSync(store, { recursive: true, mode: 0o700 });
  const digest = createHash("sha256")
    .update(args.at(-1) ?? "")
    .digest("hex");
  const lock = join(store, `lock-${digest.slice(0, 3)}`);
  const holder = await held(lock, node.env);
  const racers: ReturnType<typeof started>[] = [];
  try {
    const before = lines(tree(box));
    for (const side of [node, python]) racers.push(started(side.engine, args, cwd, side.env));
    const waiting = await Promise.all(racers.map(({ child }) => reaches(child, lock)));
    // Both have the lock file open: now give either the chance to go on without it.
    await sleep(HOLD_MS);
    const ran = racers.some(({ child }) => child.exitCode !== null);
    if (waiting.includes(false) || ran || lines(tree(box)) !== before)
      problems.push(`${label}: a keyed call did not wait for the held receipt lock`);
    holder.stdin.end();
    const replies = await Promise.all(racers.map(({ done }) => done));
    const same = replies.every((reply) => JSON.stringify(reply) === single.answer);
    if (!same || lines(tree(box)) !== single.effect)
      problems.push(
        `${label}: concurrent bundle and Python calls did not leave one effect: ${JSON.stringify(replies)}`,
      );
  } finally {
    holder.stdin.end();
    for (const { child } of racers) child.kill("SIGKILL");
  }
}

/**
 * The Node bundle's replacement for `keyedStaysPython`: it may answer keyed calls itself only while
 * it shares Python's lock and receipts.
 */
export async function keyedSharesPython(binary: string, wrap: Wrap = unwrapped): Promise<string[]> {
  const { root, env } = setUp(wrap);
  try {
    const host = prepareHost(root, env.PATH);
    const box = join(root, "box");
    const bench: Bench = {
      node: { name: "bundle", engine: wrap(stageBinary(binary, root), root), env },
      // Otherwise `orch.py` hands a released command back to the launcher.
      python: { name: "Python", engine: pythonOracle(), env: { ...env, AO_ENGINE: "python" } },
      cwd: join(box, "orchard"),
      box,
      store: join(env.HOME ?? "", ".config/agent-orchestration/.idempotency"),
      reset: () => host({ file: "true", lead: [] }, [], env),
    };
    const problems: string[] = [];
    for (const args of KEYED_PYTHON)
      await atOnce(bench, args, inTurn(bench, args, problems), problems);
    return problems;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const effects = (files: Box): string =>
  JSON.stringify(
    Object.entries(files)
      .filter(([name]) => !/\/\.idempotency(?:$|\/|\.)/u.test(name))
      .map(([name, text]) => [name, text.split("\n").length])
      .toSorted(([a], [b]) => String(a).localeCompare(String(b))),
  );

const called = (
  engine: Engine,
  args: string[],
  cwd: string,
  env: Record<string, string>,
): Reply => {
  const done = launch(engine, args, cwd, env);
  return { code: done.status, stdout: done.stdout, stderr: done.stderr };
};

type NativeBench = {
  native: Engine;
  bundle: Engine;
  python: Engine;
  cwd: string;
  box: string;
  store: string;
  env: Record<string, string>;
  pyEnv: Record<string, string>;
  noPyEnv: Record<string, string>;
  reset: () => void;
};

function checkNativeCase(bench: NativeBench, args: string[], problems: string[]): void {
  const { native, python, cwd, box, store, env, pyEnv, noPyEnv, reset } = bench;
  const label = args.join(" ");
  reset();
  const oracleAnswer = JSON.stringify(called(python, args, cwd, pyEnv));
  const oracleEffect = effects(tree(box));

  reset();
  const first = called(native, args, cwd, noPyEnv);
  if (JSON.stringify(first) !== oracleAnswer || effects(tree(box)) !== oracleEffect)
    problems.push(
      `${label}: native without Python differed: ${JSON.stringify(first)} vs ${oracleAnswer}`,
    );
  if (!existsSync(store) || !statSync(store).isFile() || (statSync(store).mode & 0o777) !== 0o600)
    problems.push(`${label}: native did not create a private 0600 SQLite store at ${store}`);
  const replay = called(native, args, cwd, noPyEnv);
  if (JSON.stringify(replay) !== oracleAnswer || effects(tree(box)) !== oracleEffect)
    problems.push(`${label}: native replay differed or wrote again: ${JSON.stringify(replay)}`);
  const nodeReplay = called(bench.bundle, args, cwd, env);
  if (JSON.stringify(nodeReplay) !== oracleAnswer || effects(tree(box)) !== oracleEffect)
    problems.push(
      `${label}: Node did not replay native SQLite store: ${JSON.stringify(nodeReplay)}`,
    );

  reset();
  const seeded = called(python, args, cwd, pyEnv);
  const seededEffect = effects(tree(box));
  const migrated = called(native, args, cwd, noPyEnv);
  if (JSON.stringify(migrated) !== JSON.stringify(seeded) || effects(tree(box)) !== seededEffect)
    problems.push(`${label}: native migration did not replay Python receipt cleanly`);
  if (
    !existsSync(store) ||
    !statSync(store).isFile() ||
    readdirSync(join(store, "..")).some((name) => name.startsWith(".idempotency.exchange-"))
  )
    problems.push(`${label}: native migration left invalid store state at ${store}`);
  const pyBlocked = called(python, [...args.slice(0, -1), "fresh-after-cutover"], cwd, pyEnv);
  if (!pyBlocked.stdout.includes("restore access") || effects(tree(box)) !== seededEffect)
    problems.push(
      `${label}: Python was not excluded after migration: ${JSON.stringify(pyBlocked)}`,
    );
}

async function raceNative(bench: NativeBench, args: string[], problems: string[]): Promise<void> {
  const { native, python, cwd, box, store, env, pyEnv, reset } = bench;
  const label = args.join(" ");
  const lock = `${store}.lock.sqlite`;
  const warmArgs = [...args.slice(0, -1), "warm-lock"];
  reset();
  const expectedAnswer = JSON.stringify(called(python, args, cwd, pyEnv));
  reset();
  called(native, warmArgs, cwd, env);
  called(native, args, cwd, env);
  const expectedEffect = effects(tree(box));
  reset();
  const warm = called(native, warmArgs, cwd, env);
  if (warm.code === 97 || !existsSync(lock)) {
    problems.push(`${label}: warm native run did not create ${lock} (exit ${warm.code})`);
    return;
  }
  const ledger = join(env.HOME ?? "", ".config/agent-orchestration/ledger.jsonl");
  const ledgerBefore = readFileSync(ledger, "utf8");
  const holder = new DatabaseSync(lock);
  holder.exec("BEGIN IMMEDIATE");
  const racers: ReturnType<typeof started>[] = [];
  let open = true;
  try {
    racers.push(started(native, args, cwd, env), started(native, args, cwd, env));
    if (process.platform === "linux") {
      const waiting = await Promise.all(racers.map(({ child }) => reaches(child, lock)));
      if (waiting.includes(false))
        problems.push(`${label}: concurrent native calls did not wait on ${lock}`);
    }
    await sleep(HOLD_MS);
    if (
      racers.some(({ child }) => child.exitCode !== null) ||
      readFileSync(ledger, "utf8") !== ledgerBefore
    )
      problems.push(`${label}: a keyed native call ran while ${lock} was held`);
    holder.close();
    open = false;
    const replies = await Promise.all(racers.map(({ done }) => done));
    if (!replies.every((r) => JSON.stringify(r) === expectedAnswer))
      problems.push(`${label}: concurrent native calls differed: ${JSON.stringify(replies)}`);
    if (effects(tree(box)) !== expectedEffect)
      problems.push(`${label}: concurrent native calls wrote more than one effect`);
  } finally {
    if (open) holder.close();
    for (const { child } of racers) child.kill("SIGKILL");
  }
}

/** @public Compare private post-cut packages without changing the coexistence checks. */
export async function keyedRunsNative(
  binary: string,
  bundle: string,
  wrap: Wrap = unwrapped,
): Promise<string[]> {
  const { root, env } = setUp(wrap);
  try {
    const host = prepareHost(root, env.PATH);
    const box = join(root, "box");
    const noPyEnv: Record<string, string> = { ...env, AO_ALLOW_PYTHON: "0" };
    delete noPyEnv.AO_ENGINE;
    const bench: NativeBench = {
      bundle: { file: process.execPath, lead: [bundle] },
      native: wrap(stageBinary(binary, root), root),
      python: pythonOracle(),
      cwd: join(box, "orchard"),
      box,
      store: join(env.HOME ?? "", ".config/agent-orchestration/.idempotency"),
      env,
      pyEnv: { ...env, AO_ENGINE: "python" },
      noPyEnv,
      reset: () => host({ file: "true", lead: [] }, [], env),
    };
    const problems: string[] = [];
    for (const args of KEYED_PYTHON) checkNativeCase(bench, args, problems);
    const first = KEYED_PYTHON[0];
    if (first !== undefined) await raceNative(bench, first, problems);
    return problems;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
