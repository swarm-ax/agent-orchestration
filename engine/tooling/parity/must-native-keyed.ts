import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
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

const HOLD_MS = 1500;
type Reply = { code: number | null; stdout: string; stderr: string };
type Box = Record<string, string>;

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

/** Lines per file, without the receipt store's sweep stamp: what a second effect would grow. */
const lines = (files: Box): string =>
  JSON.stringify(
    Object.entries(files)
      .filter(([name]) => !name.includes(".sweep"))
      .map(([name, text]) => [name, text.split("\n").length])
      .toSorted(([a], [b]) => String(a).localeCompare(String(b))),
  );

/**
 * The Node bundle's replacement for `keyedStaysPython`: it may answer keyed calls itself only while
 * it shares Python's lock and receipts. Each row runs with one key in both orders, where the second
 * engine must replay the first and write nothing, then with both at once behind the held lock.
 */
export async function keyedSharesPython(binary: string, wrap: Wrap = unwrapped): Promise<string[]> {
  const { root, env } = setUp(wrap);
  try {
    const host = prepareHost(root, env.PATH);
    // Otherwise `orch.py` hands a released command back to the launcher.
    const pythonEnv = { ...env, AO_ENGINE: "python" };
    const node = { name: "bundle", engine: wrap(stageBinary(binary, root), root), env };
    const python = { name: "Python", engine: pythonOracle(), env: pythonEnv };
    const box = join(root, "box");
    const cwd = join(box, "orchard");
    const reset = () => host({ file: "true", lead: [] }, [], env);
    const problems: string[] = [];
    for (const args of KEYED_PYTHON) {
      const label = args.join(" ");
      let single = "";
      let answer = "";
      const called = (side: typeof node): Reply => {
        const done = launch(side.engine, args, cwd, side.env);
        return { code: done.status, stdout: done.stdout, stderr: done.stderr };
      };
      for (const [first, second] of [
        [node, python],
        [python, node],
      ] as const) {
        reset();
        const before = lines(tree(box));
        // Not `host`, which restores the fixture: the second call must find the first's receipt.
        const one = called(first);
        const after = tree(box);
        const two = called(second);
        single = lines(after);
        answer = JSON.stringify(one);
        if (single === before)
          problems.push(`${label}: ${first.name} wrote no receipt or effect (exit ${one.code})`);
        if (JSON.stringify(two) !== answer || state(tree(box)) !== state(after))
          problems.push(
            `${label}: ${second.name} did not replay ${first.name}'s receipt without writing: ${answer} then ${JSON.stringify(two)}`,
          );
      }
      reset();
      const store = join(env.HOME ?? "", ".config/agent-orchestration/.idempotency");
      mkdirSync(store, { recursive: true, mode: 0o700 });
      const digest = createHash("sha256")
        .update(args.at(-1) ?? "")
        .digest("hex");
      // `cat` keeps the lock until the holder's input closes.
      const lock = join(store, `lock-${digest.slice(0, 3)}`);
      const holder = spawn("/usr/bin/flock", [lock, "sh", "-c", "echo held; exec cat"], { env });
      await new Promise((resolve) => holder.stdout.once("data", resolve));
      const before = lines(tree(box));
      const racers = [node, python].map((side) => started(side.engine, args, cwd, side.env));
      await sleep(HOLD_MS);
      if (racers.some(({ child }) => child.exitCode !== null) || lines(tree(box)) !== before)
        problems.push(`${label}: a keyed call ran while another process held its receipt lock`);
      holder.stdin.end();
      const replies = await Promise.all(racers.map(({ done }) => done));
      if (replies.some((reply) => JSON.stringify(reply) !== answer) || lines(tree(box)) !== single)
        problems.push(
          `${label}: concurrent bundle and Python calls did not leave one effect: ${JSON.stringify(replies)}`,
        );
    }
    return problems;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
