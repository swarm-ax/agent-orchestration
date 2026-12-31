import { tick, type Case } from "./harness.process.test.ts";

// The fixtures of the batch tick's tier cases: a plans folder with one item in progress on
// thread `t-1`, a snapshot of the threads, and usage rows. No test runs here.
const NOW = ["--now", "2026-03-04T05:06:07Z"];
const PLAN = [
  "# plan",
  "",
  "## Current state",
  "",
  "- Owner thread: owner-1",
  "",
  "### Items",
  "| ID | Item | State | Needs owner | Threads |",
  "| --- | --- | --- | --- | --- |",
  "| a-1 | a-1 title | in progress | no | t-1 |",
  "",
].join("\n");
export const AT_WORK = {
  id: "t-1",
  status: "running",
  last_run_outcome: "unknown",
  last_activity_at: "2026-03-04T05:00:00Z",
};
export const usage = (tier: string, thread = "t-1", source = "codex"): string =>
  JSON.stringify({
    event: "usage",
    ts: "2026-03-04T04:00:00Z",
    source,
    tier_thread: thread,
    service_tier: tier,
  }) + "\n";
/** A plans folder with one supervised item on thread `t-1`, a snapshot of `threads`, and `home`. */
export function host(
  home: Record<string, string>,
  extra: Partial<Case> = {},
  threads: unknown[] = [AT_WORK],
): Partial<Case> {
  return {
    ...extra,
    files: { "s.json": JSON.stringify({ threads }), ...extra.files },
    home: { "plans/p.md": PLAN, ...home },
    homeDirs: ["plans"],
    mutates: true,
    randomIds: true,
  };
}
export const run = (name: string, extra: Partial<Case>): Case =>
  tick(name, ["--snapshot", "s.json", ...NOW], extra);
export const defers = (name: string, extra: Partial<Case>, reason: string): Case =>
  run(name, { ...extra, mutates: false, defers: true, reason });
