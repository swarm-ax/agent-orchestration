// Fleet supervisor measurement (#615 S3d), run by hand, never by the test suite:
//   node engine/src/supervision/fixtures/bench.ts [--runs N] [--tokenizer DIR]
// It writes the seeded 100-repository fleet (fleet.ts) into a temporary home and prints a Markdown
// report. Nothing outside that home is written.
// - Size: each digest's UTF-8 bytes, the digest's own ceil(bytes / 3) estimate and, with DIR, a
//   real count from a GPT-2-style byte-level BPE (DIR holds vocab.json, merges.txt and a
//   tokenizer.json with `pre_pattern`; a whole pre-token in the vocabulary is one token).
// - Latency: the median wall time of N runs (default 7): the plan index cold and warm (in process),
//   then as processes `supervise`, `supervise digest`, `orch.py tick` and `orch.py board --json`
//   on the same plans, with `node -e 0` as the start-up floor. A quiet run is rerun until it
//   delivers nothing (quietMedian), and every timed quiet run is checked to deliver nothing.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

import { pythonRegex } from "../../parity/regex.ts";
import { buildDigest, evaluate, indexPlans, type DigestRow } from "../entry.ts";
import { fleetCase, planMarkdown } from "./fleet.ts";

const engine = join(import.meta.dirname, "..", "..", "..");
const entry = join(engine, "src", "supervision", "entry.ts");
const orch = join(engine, "..", "skills", "agent-orchestration", "scripts", "orch.py");

function option(name: string, fallback: string | undefined): string | undefined {
  const at = process.argv.indexOf(name);
  return at < 0 ? fallback : process.argv[at + 1];
}

/** GPT-2 byte-to-character table. */
function byteChars(): string[] {
  const kept = (b: number) => (b >= 33 && b <= 126) || (b >= 161 && b <= 172) || b >= 174;
  let extra = 0;
  return Array.from({ length: 256 }, (_, b) => String.fromCodePoint(kept(b) ? b : 256 + extra++));
}

function bpe(dir: string): (text: string) => number {
  const words = JSON.parse(readFileSync(join(dir, "vocab.json"), "utf8")) as Record<string, number>;
  const vocab = new Set(Object.keys(words));
  const ranks = new Map<string, number>();
  readFileSync(join(dir, "merges.txt"), "utf8")
    .split("\n")
    .forEach((line, rank) => line !== "" && !line.startsWith("#") && ranks.set(line, rank));
  const meta = JSON.parse(readFileSync(join(dir, "tokenizer.json"), "utf8")) as {
    pre_pattern: string;
  };
  const piece = pythonRegex(meta.pre_pattern);
  const pieces = function* (text: string): Generator<string> {
    let rest = text;
    while (rest !== "") {
      const found = piece.exec(rest);
      const at = found?.index ?? rest.length;
      if (at > 0) yield rest.slice(0, at);
      if (found === null) return;
      yield found[0];
      rest = rest.slice(at + found[0].length);
    }
  };
  const chars = byteChars();
  const cache = new Map<string, number>();
  const merged = (word: string): number => {
    // Byte characters are all below U+0200, one UTF-16 unit each.
    let parts = word.split("");
    for (;;) {
      let best = -1;
      let rank = Infinity;
      for (let at = 0; at < parts.length - 1; at++) {
        const found = ranks.get(`${parts[at]} ${parts[at + 1]}`);
        if (found !== undefined && found < rank) [best, rank] = [at, found];
      }
      if (best < 0) return parts.length;
      const [left, right] = [parts[best], parts[best + 1]];
      const next: string[] = [];
      for (let at = 0; at < parts.length; at++) {
        const pair = parts[at] === left && parts[at + 1] === right;
        next.push(pair ? `${left}${right}` : (parts[at] ?? ""));
        if (pair) at++;
      }
      parts = next;
    }
  };
  return (text) => {
    let total = 0;
    for (const part of pieces(text)) {
      const word = [...Buffer.from(part, "utf8")].map((b) => chars[b]).join("");
      const count = cache.get(word) ?? (vocab.has(word) ? 1 : merged(word));
      cache.set(word, count);
      total += count;
    }
    return total;
  };
}

const PASSES = 50;

/**
 * The median of `runs` calls of `call` that each deliver nothing. Under the default caps a rerun
 * at the same instant still routes the blocks an earlier run held back, so first rerun until one
 * call delivers nothing, at most PASSES times, and fail if a timed call delivers anyway.
 */
function quietMedian(
  runs: number,
  name: string,
  call: () => string,
  delivered: (out: string) => number,
): { ms: number; passes: number } {
  let passes = 1;
  while (delivered(call()) > 0) {
    if (++passes > PASSES) throw new Error(`${name} still delivers after ${PASSES} passes`);
  }
  const ms = median(runs, () => {
    const count = delivered(call());
    if (count > 0) throw new Error(`${name}: a timed quiet run delivered ${count}`);
  });
  return { ms, passes };
}

/** Envelopes on the engine's stdout, one per line. */
const envelopes = (out: string): number => out.split("\n").filter((line) => line !== "").length;
/** Blocks in `orch.py tick` text, one `orchestrator:` header each. */
const blocks = (out: string): number =>
  out.split("\n").filter((line) => line.startsWith("orchestrator:")).length;

function median(runs: number, measure: () => void): number {
  const times = Array.from({ length: runs }, () => {
    const started = performance.now();
    measure();
    return performance.now() - started;
  }).sort((a, b) => a - b);
  return times[Math.floor(runs / 2)] ?? 0;
}

function run(command: string, args: string[], env: Record<string, string>): string {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    env: { ...env, PATH: process.env.PATH ?? "" },
  });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

/** The 100-repo fleet at its busiest tick, plus a quiet tick, under a temporary home. */
function fleetHome() {
  const fleet = fleetCase(100);
  const busiest = fleet.ticks.reduce(
    (best, tick) => {
      const input = {
        now: tick.now,
        day: tick.now.slice(0, 10),
        plans: fleet.plans,
        threads: tick.threads,
      };
      const alerts = evaluate({
        ...input,
        listing: {},
        claimed: {},
        full: true,
        stall: fleet.stall,
      }).alerts;
      return alerts.length > best.alerts ? { tick, alerts: alerts.length } : best;
    },
    { tick: fleet.ticks[0], alerts: -1 },
  );
  const root = mkdtempSync(join(tmpdir(), "orch-fleet-bench-"));
  const config = join(root, ".config", "agent-orchestration");
  const plans = join(config, "plans");
  mkdirSync(plans, { recursive: true });
  for (const plan of fleet.plans) writeFileSync(join(plans, `${plan.slug}.md`), planMarkdown(plan));
  const snapshot = (tick = busiest.tick) =>
    writeFileSync(
      join(plans, ".conversations.snapshot.json"),
      JSON.stringify({ threads: tick?.threads ?? [], observed_at: tick?.now }),
    );
  snapshot();
  const assets = join(config, "assets.yaml");
  writeFileSync(
    assets,
    `preferences:\n  tick:\n    sources: local\n    stall_minutes: 60\n  fleet:\n    supervisor: on\n    supervisor_plans_dirs:\n      - ${plans}\n`,
  );
  const python = join(root, "python-plans");
  cpSync(plans, python, { recursive: true });
  return {
    root,
    plans,
    python,
    assets,
    now: busiest.tick?.now ?? "",
    quiet: fleet.ticks[0],
    snapshot,
    alerts: busiest.alerts,
    planCount: fleet.plans.length,
    itemCount: fleet.plans.reduce((sum, plan) => sum + plan.items.length, 0),
  };
}

/** The first tick's digest, read in a fresh home at that tick, so its snapshot is current. */
function firstTickDigest(): string {
  const home = fleetHome();
  try {
    home.snapshot(home.quiet);
    const now = home.quiet?.now ?? "";
    const args = [entry, "supervise", "digest", "--assets", home.assets, "--now", now];
    return run(process.execPath, args, { HOME: home.root });
  } finally {
    rmSync(home.root, { recursive: true, force: true });
  }
}

/** The #1537 worst case: 8000 rows, 200-character thread IDs, 80-character repository names. */
function worstRows(): DigestRow[] {
  return Array.from({ length: 8000 }, (_, at) => ({
    kind: at % 3 === 0 ? "failed" : "stalled",
    new: at % 2 === 0,
    repo: `org-${"o".repeat(30)}${at % 100}/repo-${"r".repeat(40)}${at % 100}`,
    plan: `plan-${"p".repeat(50)}-${at}`,
    item: `I${at % 7}`,
    thread: `thread-${at}-${"t".repeat(200)}`.slice(0, 200),
    owner: `coordinator-${at % 14}-${"c".repeat(180)}`,
    since: "2026-12-21T09:56:00Z",
    n: at + 1,
  }));
}

function main(): void {
  const runs = Number(option("--runs", "7"));
  const tokenizer = option("--tokenizer", undefined);
  const count = tokenizer === undefined ? undefined : bpe(tokenizer);
  const home = fleetHome();
  const env = { HOME: home.root };
  try {
    const ts = (...args: string[]) =>
      run(process.execPath, [entry, ...args, "--assets", home.assets, "--now", home.now], env);
    const py = (...args: string[]) =>
      run("python3", ["-I", orch, ...args, "--assets", home.assets], env);
    ts("supervise");
    const sizes: [string, string][] = [
      ["`supervise digest` (busiest tick, top_k 20)", ts("supervise", "digest")],
      ["`supervise digest --full` (busiest tick)", ts("supervise", "digest", "--full")],
    ];
    const synthetic = {
      day: "2026-12-21",
      generatedAt: "2026-12-21T10:00:00.000Z",
      cursor: 8000,
      cursorReset: false,
      cursorTruncated: false,
      dirs: 1,
      plans: 8000,
      repos: 100,
      unobserved: 0,
      notes: [],
      rows: worstRows(),
      topK: 50,
      maxTokens: 4000,
    };
    sizes.push(["synthetic worst case, top_k 50", buildDigest(synthetic).text]);
    sizes.push(["synthetic worst case, `--full`", buildDigest({ ...synthetic, full: true }).text]);
    sizes.push(["`supervise digest` (first tick)", firstTickDigest()]);
    const index = { maxChars: 200, home: home.root };
    const timings: [string, number][] = [
      ["`node -e 0` (start-up floor)", median(runs, () => run(process.execPath, ["-e", "0"], env))],
      [
        "plan index, cold (in process)",
        median(runs, () => indexPlans(home.plans, { ...index, rebuild: true })),
      ],
      ["plan index, warm (in process)", median(runs, () => indexPlans(home.plans, index))],
    ];
    const supervise = quietMedian(runs, "supervise", () => ts("supervise"), envelopes);
    timings.push(["`supervise` (warm index, quiet)", supervise.ms]);
    timings.push(["`supervise digest`", median(runs, () => ts("supervise", "digest"))]);
    const pyTick = () =>
      py(
        "tick",
        "--plans-dir",
        home.python,
        "--snapshot",
        join(home.python, ".conversations.snapshot.json"),
        "--now",
        home.now,
      );
    // The previous route's input: the per-block text an LLM routine read and routed each hour.
    sizes.push(["`orch.py tick` output (busiest tick, before)", pyTick()]);
    sizes.push([
      "`orch.py board --json`, first page (before)",
      py("board", "--json", "--plans-dir", home.python),
    ]);
    const tick = quietMedian(runs, "orch.py tick", pyTick, blocks);
    timings.push(["`orch.py tick` (quiet)", tick.ms]);
    timings.push([
      "`orch.py board --json`",
      median(runs, () => py("board", "--json", "--plans-dir", home.python)),
    ]);
    const lines = [
      `Fleet: 100 repositories, ${home.planCount} plans, ${home.itemCount} items; busiest tick ${home.now} with ${home.alerts} alerts.`,
      `Machine: ${cpus().length} logical CPUs, ${process.platform}/${process.arch}, Node ${process.version}, ${run("python3", ["--version"], env).trim()}; median of ${runs} runs.`,
      `Quiet runs: \`supervise\` delivered nothing from pass ${supervise.passes}, \`orch.py tick\` from pass ${tick.passes}; every timed quiet run delivered nothing.`,
      "",
      "| Digest | Bytes | Estimate (bytes/3) | BPE tokens | Estimate / BPE |",
      "| --- | --- | --- | --- | --- |",
      ...sizes.map(([name, text]) => {
        const bytes = Buffer.byteLength(text);
        const real = count?.(text);
        const ratio = real === undefined ? "n/a" : (Math.ceil(bytes / 3) / real).toFixed(2);
        return `| ${name} | ${bytes} | ${Math.ceil(bytes / 3)} | ${real ?? "n/a"} | ${ratio} |`;
      }),
      "",
      "| Run | Median ms |",
      "| --- | --- |",
      ...timings.map(([name, ms]) => `| ${name} | ${ms.toFixed(0)} |`),
    ];
    process.stdout.write(lines.join("\n") + "\n");
  } finally {
    rmSync(home.root, { recursive: true, force: true });
  }
}

main();
