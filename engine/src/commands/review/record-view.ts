// The ledger view of one reviewer turn under the reviews lock (_record_review, orch_review_rounds.py):
// the checkout names, the ref's rounds and peers (`_review_rows`), the turn's position, and the rows
// the report reads afterwards. The pre-lock snapshot serves every read of the turn.
import { pyTruthy } from "../landing/forge/py-value.ts";
import { aliasRepo } from "../landing/identity.ts";
import type { Aliases } from "../landing/identity.ts";
import type { Entry } from "./ledger-read.ts";
import type { Peer, Positioned } from "./moved.ts";
import { isMap, truthy } from "./projection.ts";
import type { Row } from "./projection.ts";
import { Defer } from "./report-text.ts";
import { sameRun } from "./resolutions.ts";
import { reviewRows } from "./review-rows.ts";
import { reviewRow } from "./row-types.ts";
import { need, PythonRaises } from "./values.ts";

export interface ViewPorts {
  readonly repoTransfers?: unknown;
  readonly legacyItemRefs?: unknown;
  /** `checkout_identity(repo_dir, base_tip=None, aliases=..., revision=...)`. */
  readonly checkoutIdentity: (revision: unknown) => Iterable<string>;
  /** The repository keys `ref_rows(path, ref, names, repo_dir, None, strict=True)` adds. */
  readonly refRows: (names: ReadonlySet<string>) => Iterable<string>;
  /** `iter_entries(strict=True)`: every ledger row with its position. */
  readonly entries: () => readonly Entry[];
  /** `ReviewFindingAdjudicated` rows for `attach`; without it, adjudicated rounds defer. */
  readonly adjudicationHistory?: (() => Iterable<Row>) | undefined;
  /** `_refs.shadow_match(row, admitted, reader, repo)`; without an identity snapshot, `admitted`. */
  readonly shadowMatch: (row: Row, admitted: boolean, reader: string) => boolean;
}

export type View =
  | { readonly kind: "invalid"; readonly message: string }
  | {
      readonly kind: "view";
      readonly names: ReadonlySet<string>;
      readonly rows: readonly Row[];
      readonly peers: readonly Peer[];
      /** The turn's 1-based position among the ref's rows. */
      readonly n: number;
      /** The review, escalation and selection rows `_finding_total` and `_selected_rung` read. */
      readonly report: () => readonly Positioned<number>[];
    };

const SELECTION = ["event", "role", "repo", "ref", "effective", "requested"];

/** The fields `_selected_rung` reads from a selection row; any other JSON type defers. */
function selection(raw: Entry[1]): Row {
  const row: Record<string, unknown> = {};
  for (const key of SELECTION) {
    const value = raw.get(key);
    if (value === undefined) continue;
    if (value !== null && typeof value !== "string" && typeof value !== "boolean")
      throw new Defer("a selection row field is not a string");
    row[key] = value;
  }
  return row;
}

function reportRows(entries: readonly Entry[]): Positioned<number>[] {
  const rows: Positioned<number>[] = [];
  for (const [position, raw] of entries) {
    const event = raw.get("event");
    if (event === "review-round" || event === "escalate") rows.push([position, reviewRow(raw)]);
    else if (event === "select") rows.push([position, selection(raw)]);
  }
  return rows;
}

/** Python computes the checkout identity before acquiring the reviews lock. */
export function reviewCheckoutNames(record: Row, ports: ViewPorts): Set<string> {
  const revision = truthy(record._candidate) ? record.base : record.head;
  const names = new Set(ports.checkoutIdentity(truthy(revision) ? revision : "HEAD"));
  if (typeof record.repo === "string") names.add(record.repo);
  return names;
}

function checkoutNames(names: Set<string>, aliases: Aliases, ports: ViewPorts): Set<string> {
  for (const name of ports.refRows(names)) names.add(name);
  for (const name of Array.from(names)) {
    const alias = aliasRepo(name, aliases);
    if (alias !== null) names.add(alias);
  }
  return names;
}

/** `_record_review` up to the self-review stop: the names, the rows, the peers and the position. */
export function reviewView(
  record: Row,
  aliases: Aliases,
  ports: ViewPorts,
  entries: readonly Entry[],
  checkout: Set<string>,
): View {
  const [event, run, repo, ref] = ["event", "run_id", "repo", "ref"].map((key) =>
    need(record, key),
  );
  if (Array.isArray(repo) || isMap(repo)) throw new PythonRaises("unhashable repo");
  if ([event, run, repo, ref].some((value) => typeof value !== "string"))
    throw new Defer("a turn key that is not a string");
  const names = checkoutNames(checkout, aliases, ports);
  const found = reviewRows(entries, {
    repo: repo as string,
    ref: ref as string,
    event: event as string,
    names,
    aliases,
    candidate: event === "review-round" ? (run as string) : undefined,
    history: ports.adjudicationHistory,
    shadowMatch: ports.shadowMatch,
  });
  if (found.kind === "invalid") return found;
  const index = found.rows.findIndex((row) => sameRun(row.run_id, run));
  let report: Positioned<number>[] | undefined;
  return {
    kind: "view",
    names,
    rows: found.rows,
    peers: found.peers,
    n: index < 0 ? found.rows.length + 1 : index + 1,
    report: () => (report ??= reportRows(entries)),
  };
}

/**
 * a2b-r1 F1: what the ledger defers on, raised before the folder and the reviews lock exist, since
 * Python reruns the whole command: the read's own defers, and a review row of any ref with
 * adjudication IDs (a superset of the ref's rows `reviewRows` defers on under the lock). Any other
 * error is reported under the lock without a second read.
 */
export function deferBeforeLock(
  ports: Pick<ViewPorts, "entries" | "adjudicationHistory">,
): () => readonly Entry[] {
  let entries: readonly Entry[];
  try {
    entries = ports.entries();
  } catch (error) {
    if (error instanceof Defer) throw error;
    return () => {
      throw error;
    };
  }
  if (
    ports.adjudicationHistory === undefined &&
    entries.some(([, raw]) => pyTruthy(raw.get("adjudication_ids") ?? null))
  )
    throw new Defer("adjudicated rounds need the adjudication history");
  return () => entries;
}
