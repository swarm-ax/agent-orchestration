// `retro_advice` in orch_backlog.py: the backlog ranking over the report's own rows. Whatever the
// ranking cannot decide defers the whole report.
import { retroAdvice } from "../../backlog/format.ts";
import { loadBacklog } from "../../backlog/host.ts";
import { deferNow, type RetroEnv } from "../../commands-retro/types.ts";
import type { Row } from "./ledger.ts";

type Entry = readonly [number, Row];
type Where = { repo: string; assetsPath: string; ledger: string; now: string | undefined };

export function formatBacklogNote(
  env: RetroEnv,
  where: Where,
  entries: readonly Entry[],
  rows: readonly Entry[],
): string {
  const source = () =>
    entries.flatMap(([pos, row]) =>
      typeof row.event === "string" ? [{ line: pos + 1, row, source: JSON.stringify(row) }] : [],
    );
  const backlog = loadBacklog(
    {
      cwd: env.cwd,
      env: env.env ?? {},
      repo: where.repo,
      assets: where.assetsPath,
      repoDir: undefined,
      plansDir: undefined,
      plan: undefined,
      ledger: where.ledger,
      now: where.now,
      rows: source,
      saves: [],
    },
    () => deferNow("an unreadable plan"),
  );
  return retroAdvice(backlog, rows);
}
