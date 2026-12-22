import { c, runCases, type Case, type Run } from "./harness.process.test.ts";

// Seeded random sequences of select, complete and friction runs over a few refs, roles and
// repositories, replayed on one ledger by the real orch.py and by the port: every exit code,
// output line and byte of the tree must agree, including the warnings a complete earns.
const SEQUENCES = Number(process.env.LEDGER_SEQUENCES ?? "24");
const STEPS = 7;

function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

const pickOne = <T>(next: () => number, items: readonly T[]): T =>
  items[Math.floor(next() * items.length)] as T;

const CORE: Record<string, readonly string[]> = {
  complexity: ["trivial", "standard", "hard", "frontier"],
  risk: ["low", "medium", "high"],
  provider: ["openai", "claude", "p"],
  model: ["gpt", "opus", "m-1"],
  effort: ["low", "high", "max"],
};

function step(next: () => number, index: number): Run {
  const now = `2026-01-01T00:${String(index).padStart(2, "0")}:00+00:00`;
  const repo = pickOne(next, ["r", "r", "s"]);
  const ref = pickOne(next, ["item-1", "item-1", "item-2", "a.b"]);
  const role = pickOne(next, ["reviewer", "reviewer", "orchestrator", "implementer"]);
  const kind = next();
  if (kind < 0.25)
    return [
      "log",
      "--event",
      "friction",
      "--repo",
      repo,
      "--ref",
      ref,
      "--note",
      pickOne(next, ["a note", "gate failed: twice", "x"]),
      "--category",
      pickOne(next, ["navigation", "refusal", "unknown"]),
      "--severity",
      pickOne(next, ["P0", "P2", "P3"]),
      ...(next() < 0.3 ? ["--unlinked"] : next() < 0.3 ? ["--issue", "#12"] : []),
      "--now",
      now,
    ];
  const core = Object.entries(CORE).flatMap(([name, values]) =>
    kind < 0.55 || next() < 0.35 ? ["--" + name, pickOne(next, values)] : [],
  );
  const complete = kind >= 0.55;
  return [
    "log",
    "--event",
    complete ? "complete" : "select",
    "--repo",
    repo,
    ...(next() < 0.9 ? ["--ref", ref] : []),
    "--role",
    role,
    ...(complete ? ["--outcome", pickOne(next, ["ok", "ok", "rework"])] : []),
    ...(complete && core.length < 10 && next() < 0.5 ? [] : core),
    ...(next() < 0.2 ? ["--surface", "conversation"] : []),
    ...(next() < 0.2 ? ["--ui"] : []),
    ...(next() < 0.2 ? ["--findings", String(Math.floor(next() * 5))] : []),
    "--now",
    now,
  ];
}

const cases: Case[] = Array.from({ length: SEQUENCES }, (_, seed) => {
  const next = prng(seed + 1);
  return c(
    `sequence ${seed}`,
    Array.from({ length: STEPS }, (__, index) => step(next, index)),
  );
});

await runCases(cases);
