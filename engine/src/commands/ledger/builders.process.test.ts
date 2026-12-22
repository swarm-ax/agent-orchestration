import { args, fin, sel, type Case, type Over, type Run } from "./harness.process.test.ts";

// `log --ref` (select and complete) and `log --event friction`, each against the real orch.py:
// the same exit code, stdout, stderr and tree. A `d` case defers and writes nothing.
export const NOW = "2026-01-01T00:00:00+00:00";
export const NO_CORE: Over = {
  complexity: null,
  risk: null,
  provider: null,
  model: null,
  effort: null,
};
export const FILL: Over = {
  complexity: "hard",
  risk: "high",
  provider: "claude",
  model: "opus",
  effort: "high",
};

export const ref = (name = "item-1"): string[] => ["--ref", name];
/** A select of `item-1` by a reviewer, and the complete that closes it without repeating itself. */
export const pick = (over: Over = {}, ...extra: string[]): Run => sel(over, ...ref(), ...extra);
export const close = (over: Over = {}, ...extra: string[]): Run =>
  fin({ ...NO_CORE, ...over }, ...ref(), ...extra);
const FRICTION: Over = {
  event: "friction",
  repo: "r",
  ref: "item-1",
  note: "A short note",
  category: "navigation",
  severity: "P2",
  now: NOW,
};
export const rub = (over: Over = {}, ...extra: string[]): Run => [
  "log",
  ...Object.entries({ ...FRICTION, ...over }).flatMap(([name, value]) =>
    value === null ? [] : [`--${name}`, value],
  ),
  ...extra,
];
export const row = (fields: Record<string, unknown>): string =>
  JSON.stringify({
    ts: "2025-12-31T00:00:00+00:00",
    event: "select",
    repo: "r",
    surface: "subagent",
    complexity: "trivial",
    risk: "low",
    provider: "openai",
    model: "gpt",
    effort: "low",
    ui: false,
    reviewer: null,
    outcome: null,
    findings: null,
    ref: "item-1",
    role: "reviewer",
    service_tier: "default",
    quota_multiplier: 1,
    ...fields,
  }) + "\n";
export const ledger = (...lines: string[]): Partial<Case> => ({
  home: { "ledger.jsonl": lines.join("") },
});
export const IDENTITY = { version: 1, kind: "local", namespace: "r", local_id: "item-1" };

/** Each route with a run, the files it needs, and (when it anchors a checkout) the implementer's run. */
export const routes: {
  name: string;
  run: Run;
  more: Partial<Case>;
  anchored?: Run;
  also?: Partial<Case>;
}[] = [
  { name: "friction", run: rub(), more: {} },
  { name: "select --ref", run: pick(), more: {}, anchored: args({}, ...ref()) },
  {
    name: "complete --ref",
    run: close(),
    more: ledger(row({})),
    anchored: fin({ ...NO_CORE, role: "implementer" }, ...ref()),
    also: ledger(row({ role: "implementer" })),
  },
];
