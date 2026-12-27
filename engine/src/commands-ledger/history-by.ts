import { join } from "node:path";

import { historyAssets } from "../commands/ledger/history-assets.ts";
import { ledgerLines } from "../commands/ledger/reader.ts";
import { entryRole, ledgerRefKey, parsePme } from "../commands/review/ledger-fields.ts";
import { openCatalog } from "../host/catalog.ts";
import { parseEntryLine, retention, type Row } from "../host/ledger.ts";
import { roundHalfEven } from "../outcomes/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { norm, resolver, type Resolve } from "../reviewer-selection/entry.ts";
import { parseFlags, text, type Spec } from "./argv.ts";
import { deferNow, handled, type LedgerCommandResult, type LedgerEnv } from "./types.ts";

const BY: Spec = {
  command: "history",
  valued: { "--role": ["implementer"], "--by": ["model,effort"] },
  switches: ["--full"],
  required: [],
};
const EVENTS = ["select", "complete", "escalate", "usage"];
const PLAIN_NAME = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]*\Z`);
const CAP = 10;

type Group = {
  key: string;
  model: string;
  display: string;
  refs: Set<string>;
  escalations: number;
  done: number;
  rework: number;
  findings: number;
  counted: number;
};

function rowRung(row: Row): string {
  const { provider, model, effort } = row;
  if (typeof provider !== "string" || typeof model !== "string" || typeof effort !== "string")
    deferNow("grouping needs Python");
  return `${provider}:${model}@${effort}`;
}

function groupOf(groups: Map<string, Group>, raw: string, lookup: Resolve): Group {
  const rung = parsePme(raw);
  if (rung === undefined) deferNow("grouping needs Python");
  const [provider, model, effort] = rung;
  if (!PLAIN_NAME.test(provider) || !PLAIN_NAME.test(model)) deferNow("grouping needs Python");
  const [matched, ambiguous] = lookup(model, false, true);
  const id = matched?.get("id") ?? norm(model);
  if (ambiguous || typeof id !== "string" || !PLAIN_NAME.test(id))
    deferNow("grouping needs Python");
  const key = `${norm(provider)}:${norm(id)}@${effort}`;
  const display = `${provider}:${id}@${effort}`;
  let group = groups.get(key);
  if (group === undefined) {
    group = {
      key,
      model: norm(id),
      display,
      refs: new Set(),
      escalations: 0,
      done: 0,
      rework: 0,
      findings: 0,
      counted: 0,
    };
    groups.set(key, group);
  }
  group.display = display;
  return group;
}

// CPython formats the binary quotient with ties to even. Exact half-tenths have odd quarters.
function findingsAverage(group: Group): string {
  if (group.counted === 0) return "n/a";
  const mean = group.findings / group.counted;
  const size = Math.abs(mean);
  const nearest = size.toFixed(1);
  const digit = Number(nearest.at(-1));
  const fixed =
    (size * 4) % 2 === 1 && digit % 2 === 1 ? nearest.slice(0, -1) + String(digit - 1) : nearest;
  return (mean < 0 ? "-" : "") + fixed;
}

function render(group: Group, lookup: Resolve): string {
  const cost = lookup(group.model, true, true)[0]?.get("cost") ?? "";
  if (typeof cost !== "string") deferNow("grouping needs Python");
  const rework = group.done === 0 ? "n/a" : `${roundHalfEven((100 * group.rework) / group.done)}%`;
  return (
    `${group.display}: ${group.refs.size} item(s); rework ${rework}; ` +
    `findings avg ${findingsAverage(group)}; escalations ${group.escalations}; cost ${cost === "" ? "?" : cost}`
  );
}

type Attempt = { group: Group; finish?: Row };

function countFinish({ group, finish }: Attempt): void {
  if (finish?.outcome === "ok" || finish?.outcome === "rework") {
    group.done++;
    if (finish.outcome === "rework") group.rework++;
  }
  if (typeof finish?.findings === "number") {
    group.findings += finish.findings;
    if (!Number.isSafeInteger(finish.findings) || !Number.isSafeInteger(group.findings))
      deferNow("grouping needs Python");
    group.counted++;
  }
}

function grouping(ledger: string, lookup: Resolve): Group[] {
  const retain = retention();
  const groups = new Map<string, Group>();
  const open = new Map<string, Attempt>();
  const attempts: Attempt[] = [];
  for (const { text: line } of ledgerLines(ledger, { stable: true })) {
    const row = parseEntryLine(line, "skipMalformed", (event) =>
      EVENTS.some((kind) => kind === event),
    );
    if (row === undefined) continue;
    if (row.event === "usage" && row.role === "implementer" && Object.hasOwn(row, "service_tier"))
      deferNow("grouping needs Python");
    if (entryRole(row) !== "implementer") continue;
    const ref = ledgerRefKey(row.ref);
    if (ref === null) continue;
    if (row.event === "escalate" && typeof row.from === "string") {
      retain(line.length);
      groupOf(groups, row.from, lookup).escalations++;
    }
    if (row.event !== "select" && row.event !== "complete") continue;
    retain(line.length);
    let attempt = open.get(ref);
    if (row.event === "select" || attempt === undefined) {
      const group = groupOf(groups, rowRung(row), lookup);
      group.refs.add(ref);
      attempt = { group };
      attempts.push(attempt);
      open.set(ref, attempt);
    }
    if (row.event === "complete") attempt.finish = row;
  }
  for (const attempt of attempts) countFinish(attempt);
  return Array.from(groups.values()).sort(
    (a, b) => b.refs.size - a.refs.size || (a.key < b.key ? -1 : Number(a.key > b.key)),
  );
}

export function historyBy(argv: readonly string[], input: LedgerEnv): LedgerCommandResult {
  const flags = parseFlags(BY, argv);
  if (text(flags, "--role") !== "implementer" || text(flags, "--by") !== "model,effort")
    deferNow("flag needs argparse");
  const { cwd, assetsPath, env } = input;
  if (env === undefined || env.PYTHONINTMAXSTRDIGITS !== undefined)
    deferNow("grouping needs Python");
  const { folder } = historyAssets(cwd, assetsPath, env, undefined, true, true);
  const lookup = resolver(openCatalog({ cwd, assetsPath, env }));
  const groups = grouping(join(folder, "ledger.jsonl"), lookup);
  const lines = groups.map((group) => render(group, lookup));
  if (!flags.has("--full") && lines.length > CAP) {
    lines.length = CAP;
    lines.push(`… ${groups.length - CAP} more (rerun with --full)`);
  }
  return handled(0, [...lines, `ok: ${groups.length} combination(s) for role implementer`]);
}
