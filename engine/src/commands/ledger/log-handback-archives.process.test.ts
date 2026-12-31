import { chmodSync } from "node:fs";
import { join } from "node:path";

import { NO_CORE, ref, row } from "./builders.process.test.ts";
import { c, checkCli, d, fin, runCases, rx, type Box } from "./harness.process.test.ts";

const ARCHIVE = "ledger.jsonl.archive-0000000000000001";
const ACTIVE = "ledger.jsonl";
const SELECT = { role: "implementer", run_id: "turn-1", ts: "2026-01-01T00:00:00+00:00" };
const RUNG = "openai:gpt@low";
const logged = rx`"event":"complete"[^\n]*"run_id":"turn-1"`;
const run = (outcome = "incomplete", ...extra: string[]) =>
  fin({ ...NO_CORE, role: "implementer", outcome }, ...ref(), "--run-id", "turn-1", ...extra);
const rotated = (archived: string, active = "") => ({
  home: { [ARCHIVE]: archived, [ACTIVE]: active },
});

/*
 * Route                              Answer                        Forbidden effects
 * Numbered archives, proven select   Append one native complete    Rewriting an archive, extra receipt
 * Same latest outcome for exact run  Already logged                Any row append
 * New outcome for exact run          Append once                   Dedup by outcome anywhere in history
 * Move active to archive before lock Append to new active          Re-reading one selection twice
 * A second writer appends the same  Already logged                A second append under the lock
 * Unsupported/read failure           Defer with original argv      Lock creation, host or ledger writes
 * Unrelated attempts                 Ignore for receipt            Treat as the requested implementer's turn
 */
await runCases([
  c("handback inherits a selection from a numbered archive", [run()], {
    ...rotated(row(SELECT), row({ ...SELECT, ref: "other" })),
    has: logged,
  }),
  c("a select in the active segment follows unrelated archived rows", [run("blocked-design")], {
    ...rotated(row({ ...SELECT, role: "reviewer" }), row(SELECT)),
    has: logged,
  }),
  c("a repeated handback is counted once across segments", [run(), run()], {
    ...rotated(row(SELECT)),
    has: rx`^([^\n]*\n)$`,
  }),
  c(
    "a different latest outcome can be replaced and then replayed",
    [run("incomplete"), run("blocked-design"), run("incomplete"), run("incomplete")],
    {
      ...rotated(row(SELECT)),
      has: rx`^([^\n]*\n){3}$`,
    },
  ),
  c(
    "an archived completion participates in deduplication",
    [run()],
    rotated(
      row(SELECT) + row({ ...SELECT, event: "complete", outcome: "incomplete", effective: RUNG }),
    ),
  ),
  c("a later handback inherits fields from the whole receipt history", [run()], {
    ...rotated(
      row(SELECT) +
        JSON.stringify({
          repo: "r",
          ref: "item-1",
          ...SELECT,
          event: "complete",
          outcome: "incomplete",
          effective: RUNG,
          complexity: "hard",
        }) +
        "\n" +
        JSON.stringify({
          repo: "r",
          ref: "item-1",
          ...SELECT,
          event: "complete",
          outcome: "blocked-design",
        }) +
        "\n",
    ),
    has: rx`"event":"complete"[^\n]*"complexity":"hard"`,
  }),
  d(
    "a truthy effective mapping does not fall back to the selected rung",
    [run()],
    rotated(row({ ...SELECT, effective: { value: RUNG } })),
  ),
  d(
    "a malformed numbered archive defers before the lock",
    [run()],
    rotated("not JSON\n", row(SELECT)),
  ),
  d(
    "an alternate run for the same item defers before the lock",
    [run()],
    rotated(row(SELECT), row({ ...SELECT, run_id: "turn-2" })),
  ),
  d(
    "a verified dispatch for the same item defers before the lock",
    [run()],
    rotated(
      row(SELECT) + row({ ...SELECT, event: "dispatch-check", result: "ok", effective: RUNG }),
    ),
  ),
  d("a rollup is outside the numbered archive route", [run()], {
    home: { ...rotated(row(SELECT)).home, "ledger.jsonl.rollup": "" },
  }),
  d("full log retains its archive guard", [run("incomplete", "--full")], rotated(row(SELECT))),
  d(
    "catalog log retains its archive guard",
    [run("incomplete", "--catalog", "other.yaml")],
    rotated(row(SELECT)),
  ),
  d(
    "fast log retains its archive guard",
    [run("incomplete", "--service-tier", "fast")],
    rotated(row(SELECT)),
  ),
]);

const empty = ["[]", "{}", '""', "0", "0.0", "null"];
const withValue = (fields: Record<string, unknown>, key: string, value: string): string =>
  row({ ...fields, [key]: "EMPTY_VALUE" }).replace('"EMPTY_VALUE"', value);
const explicit = run("incomplete", "--effective", RUNG);

await runCases(
  empty.flatMap((value) => [
    c(`effective ${value} falls back to the selected rung`, [run()], {
      ...rotated(withValue(SELECT, "effective", value)),
      has: logged,
    }),
    c(`role ${value} uses the legacy implementer role`, [run()], {
      ...rotated(withValue(SELECT, "role", value)),
      has: logged,
    }),
    ...["event", "repo", "ref"].map((key) =>
      c(`a row with ${key} ${value} cannot displace the receipt`, [run()], {
        ...rotated(withValue(SELECT, key, value), row(SELECT)),
        has: logged,
      }),
    ),
    ...["run_id", "worker_run", "ts"].map((key) =>
      d(`an unproven ${key} ${value} defers`, [run()], rotated(withValue(SELECT, key, value))),
    ),
    ...["provider", "model", "effort", "complexity", "risk"].map((key) =>
      c(`an explicit rung omits falsey inherited ${key} ${value}`, [explicit], {
        ...rotated(withValue(SELECT, key, value)),
        has: logged,
      }),
    ),
    d(
      `an unsupported earlier completion outcome ${value} defers`,
      [explicit],
      rotated(row(SELECT) + withValue({ ...SELECT, event: "complete" }, "outcome", value)),
    ),
    c(`an explicit worker run takes precedence over run_id ${value}`, [run()], {
      ...rotated(withValue({ ...SELECT, worker_run: "turn-1" }, "run_id", value)),
      has: logged,
    }),
    c(`a dispatch check with result ${value} does not establish a receipt`, [run()], {
      ...rotated(
        row(SELECT) +
          withValue({ ...SELECT, event: "dispatch-check", role: "reviewer" }, "result", value),
      ),
      has: logged,
    }),
  ]),
);
await checkCli(
  d(
    "unsupported archive input passes the original retry command",
    [run()],
    rotated(row(SELECT), row({ ...SELECT, run_id: "turn-2" })),
  ),
);

// Both engines invoke this probe after building the receipt and before locking the writer.
const atCheckoutHead = (event: string) => ({
  "bin/git": `#!/bin/sh
case "$*" in
  *'HEAD^{commit}')
    if [ ! -f "$HOME/race-fired" ]; then
      ${event}
      : > "$HOME/race-fired"
    fi
    ;;
esac
exit 1
`,
});
const headProbe = {
  env: ({ home }: Box) => ({ PATH: `${join(home, "bin")}:${process.env.PATH ?? ""}` }),
  setup: ({ home }: Box) => chmodSync(join(home, "bin/git"), 0o700),
};
await runCases([
  c("rotation between resolving the receipt and taking the lock matches Python", [run()], {
    home: {
      ...rotated(row(SELECT), row({ ...SELECT, ref: "other" })).home,
      ...atCheckoutHead(
        `mv "$HOME/${ACTIVE}" "$HOME/${ACTIVE}.archive-0000000000000002"
      : > "$HOME/${ACTIVE}"`,
      ),
    },
    ...headProbe,
    has: rx`^\{[^\n]*"event":"complete"[^\n]*\n$`,
  }),
  c("a second writer records the same handback before the lock", [run()], {
    home: {
      ...rotated(row(SELECT)).home,
      "ledger.jsonl.write.lock.sqlite": "",
      "second-row": row({ ...SELECT, event: "complete", outcome: "incomplete", effective: RUNG }),
      ...atCheckoutHead(`cat "$HOME/second-row" >> "$HOME/${ACTIVE}"`),
    },
    ...headProbe,
    has: rx`^([^\n]*\n)$`,
  }),
  d("an ordered layout defers before creating a lock", [run()], {
    home: { ...rotated(row(SELECT)).home, "ledger.jsonl.order": "M" },
  }),
]);
