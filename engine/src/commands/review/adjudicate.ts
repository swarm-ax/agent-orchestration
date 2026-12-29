// Write side of orch_review_adjudicate.py: `--adjudicate` JSON parsing, proof verification,
// adjudication preparation, and emission/reconciliation under the review lock (O18-4).
import { spawnUtf8Exec } from "../../core/entry.ts";
import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { isDict, pyJsonLoads, type PyJson } from "../landing/forge/py-json.ts";
import { verifyProofs } from "./adjudicate-proofs.ts";
import { numberedRounds } from "./outcome.ts";
import { isMap, truthy, type Row } from "./projection.ts";
import { reviewGit, type Git } from "./refs.ts";
import { runKey, sameRun, type Retry } from "./resolutions.ts";
import { adjudicationIdentifier, readAdjudicationRows } from "./review-adjudicate.ts";

export { verifyProofs };

export const ADJUDICATION_EVENT = "ReviewFindingAdjudicated";
export const ADJUDICATION_EXAMPLE =
  '--adjudicate \'{"finding_id":"F1","original_class":"security",' +
  '"adjudicated_class":"accepted-risk","reason_code":"unreachable_guard",' +
  '"evidence_ref":"src/app.py:12","note":"Guard rejects this input"}\'';

const REASONS = new Set(
  "contrived_input unreachable_guard trusted_boundary_only fault_injection_only duplicate_of_fixed".split(
    " ",
  ),
);
const DISPOSITIONS = new Set(["accepted-risk", "follow-up"]);
const REQUIRED = "finding_id original_class adjudicated_class reason_code evidence_ref note".split(
  " ",
);
const ALLOWED = new Set<string>([...REQUIRED, "actor_role"]);
const UNPRINTABLE = pythonRegex(String.raw`[\p{C}\p{Zl}\p{Zp}]|(?! )\p{Zs}`);

export type AdjudicationDisposition = Readonly<Record<string, string>>;
export type VerdictReconciler = (r: Record<string, unknown>, o: Row, p?: Row | null) => boolean;
type ReportItem = { finding_id: string; original_class: string; original_reach: string };
type Snapshot = { readonly rounds: readonly Row[]; readonly decision: Row };
type Emission = { readonly effective: Row; readonly events: readonly Row[] };
type TurnCtx = { readonly previous: Row; readonly implementers: ReadonlySet<string> };
export type AdjudicationTailHooks = {
  adjudications: (eff: Row, t: TurnCtx, s: Snapshot) => AdjudicationDisposition[] | string;
  prepareEmitAdjudications: (
    eff: Row,
    outcomes: readonly Row[],
    prev: Row,
    now: string,
  ) => Emission;
};
export type PrepareAdjudicationsInput = Readonly<{
  values: readonly unknown[] | undefined;
  row: Row;
  previous: Row;
  options: Row;
  snapshot: Snapshot;
  authors: ReadonlySet<string>;
  retry: Retry;
  git: Git;
}>;

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const badSpec = (): Error =>
  new Error(`invalid or duplicate disposition; use ${ADJUDICATION_EXAMPLE}`);

function validateSpecMap(raw: PyJson, seen: Set<string>): AdjudicationDisposition {
  if (!isDict(raw)) throw badSpec();
  const obj: Record<string, string> = {};
  const state = { valid: true };
  raw.forEach((v, k) => {
    if (!ALLOWED.has(k) || typeof v !== "string" || strip(v) === "" || UNPRINTABLE.test(v))
      state.valid = false;
    else obj[k] = v;
  });
  const id = obj.finding_id ?? "";
  if (
    !state.valid ||
    REQUIRED.some((k) => !Object.hasOwn(obj, k)) ||
    (obj.actor_role ?? "orchestrator") !== "orchestrator" ||
    !REASONS.has(obj.reason_code ?? "") ||
    Array.from(strip(obj.note ?? "")).length < 12 ||
    !DISPOSITIONS.has(obj.adjudicated_class ?? "") ||
    seen.has(id)
  )
    throw badSpec();
  seen.add(id);
  return obj;
}

/** `specs(values)`: parse and validate `--adjudicate` JSON objects or arrays of objects. */
export function parseAdjudicationSpecs(values: readonly unknown[]): AdjudicationDisposition[] {
  const out: AdjudicationDisposition[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    let raw: PyJson = null;
    if (typeof value === "string")
      try {
        raw = pyJsonLoads(value, true);
      } catch {
        raw = null;
      }
    const items: readonly PyJson[] = Array.isArray(raw) ? (raw.length > 0 ? raw : [null]) : [raw];
    for (const item of items) out.push(validateSpecMap(item, seen));
  }
  return out;
}

function readPriorAdjudications(rounds: readonly Row[]): Map<string, Row> {
  const prior = new Map<string, Row>();
  for (const old of rounds) {
    if (!Array.isArray(old._adjudications)) continue;
    for (const d of old._adjudications as readonly unknown[])
      if (isMap(d) && typeof d.adjudication_id === "string") prior.set(d.adjudication_id, d);
  }
  return prior;
}

function resolveDisposition(
  spec: AdjudicationDisposition,
  items: readonly ReportItem[],
  row: Row,
  run: string,
  atCap: boolean,
): { readonly data: AdjudicationDisposition; readonly hard: boolean } {
  const item = items.find((e) => e.finding_id === spec.finding_id);
  const kind = spec.original_class ?? "";
  if (!item || item.original_class !== kind || kind === "follow-up" || kind === "accepted-risk")
    throw new Error(`match the original ITEMS entry; use ${ADJUDICATION_EXAMPLE}`);
  if (kind === "ci-fail") throw new Error("fix ci-fail and rerun CI");
  const hard = kind !== "other";
  if (hard && atCap)
    throw new Error("hard downgrade at cap or final-review requires --needs-owner or a fix");
  const data: Record<string, string> = {
    ...item,
    repo: str(row.repo),
    ref: str(row.ref),
    round_run_id: run,
    actor_run_id: run,
    actor_model: truthy(row.model) ? str(row.model) : "unknown",
    actor_role: "orchestrator",
    fencing_token: truthy(row.head) ? str(row.head) : run,
    ...spec,
  };
  data.adjudication_id = adjudicationIdentifier(data, row);
  return { data, hard };
}

const hardLimit = (options: Row): number => {
  const lim = options.max_orchestrator_hard_adjudications;
  return typeof lim === "number" && Number.isInteger(lim) && lim >= 0 ? lim : 2;
};

const isHard = (d: Row): boolean => d.original_class !== "other" && d.actor_role === "orchestrator";

function prepareInner(input: PrepareAdjudicationsInput): AdjudicationDisposition[] {
  const { values, row, previous, options, snapshot, authors, git } = input;
  const requests = parseAdjudicationSpecs(values ?? []);
  const items = Array.isArray(row.items) ? (row.items as readonly ReportItem[]) : [];
  if (items.length === 0 || truthy(previous))
    throw new Error(
      `use a fresh --from-report with ITEMS: F1:security and ${ADJUDICATION_EXAMPLE}`,
    );
  const run = str(row.run_id);
  const key = runKey(run);
  if ((key !== undefined && authors.has(key)) || sameRun(run, row.implementer_run))
    throw new Error("implementer cannot adjudicate; dispatch an independent review");
  const limit = hardLimit(options);
  const prior = readPriorAdjudications(snapshot.rounds);
  const rc = typeof options.round_counting === "string" ? options.round_counting : undefined;
  const ordinary = numberedRounds([...snapshot.rounds, row], { round_counting: rc }).at(-1) ?? 0;
  const atCap =
    truthy(row.cap_decision) || truthy(snapshot.decision) || ordinary >= Number(options.max_rounds);
  const [outcomes, refs]: [AdjudicationDisposition[], string[]] = [[], []];
  let hasHard = false;
  for (const spec of requests) {
    const { data, hard } = resolveDisposition(spec, items, row, run, atCap);
    hasHard = hasHard || hard;
    refs.push(spec.evidence_ref ?? "");
    prior.set(data.adjudication_id ?? "", data);
    outcomes.push(data);
  }
  if (hasHard && Array.from(prior.values()).filter(isHard).length > limit)
    throw new Error(
      `hard adjudication limit ${limit} reached; fix findings or request --needs-owner`,
    );
  if (!verifyProofs(git, row.head, refs))
    throw new Error(
      `verify evidence_ref path:line or path::test at --head; use ${ADJUDICATION_EXAMPLE}`,
    );
  return outcomes;
}

/** `prepare_adjudications`: validate inline `--adjudicate` payloads, proofs, and hard budget. */
export function prepareAdjudications(
  input: PrepareAdjudicationsInput,
): AdjudicationDisposition[] | string {
  if (input.values === undefined || input.values.length === 0) return [];
  try {
    return prepareInner(input);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return `hold review recording: ${msg}; record original findings with ${input.retry(input.row, [])}`;
  }
}

const sameDisp = (a: Row, b: Row): boolean =>
  Object.keys(a).length === Object.keys(b).length &&
  Object.keys(a).every((k) => Object.hasOwn(b, k) && a[k] === b[k]);

/** Attach `adjudication_ids` + `_adjudications`, reconcile cap verdict, and build deduplicated events. */
export function buildAdjudicationEmission(
  effective: Row,
  outcomes: readonly Row[],
  previous: Row,
  options: Row,
  now: string,
  existing: readonly Row[],
  reconcile?: VerdictReconciler,
): Emission {
  const next: Record<string, unknown> = {
    ...effective,
    adjudication_ids: outcomes.map((d) => str(d.adjudication_id)),
    _adjudications: outcomes,
  };
  reconcile?.(next, options, previous);
  const seen = existing
    .filter((r) => r.event === ADJUDICATION_EVENT && isMap(r.data))
    .map((r) => r.data as Row);
  const events: Row[] = [];
  for (const data of outcomes) {
    if (seen.some((prev) => sameDisp(prev, data))) continue;
    seen.push(data);
    events.push({ schema: 1, event: ADJUDICATION_EVENT, ts: now, data });
  }
  return { effective: next, events };
}

/** Builds `adjudications` + `prepareEmitAdjudications` tail hooks for `nodeTailHooks`. */
export function adjudicationTail(i: {
  adjudicate: boolean;
  adjudicateValues?: readonly unknown[] | undefined;
  options?: Row | undefined;
  retry?: Retry | undefined;
  ledgerPath?: string | undefined;
  repoDir?: string | undefined;
  env?: Readonly<Record<string, string | undefined>> | undefined;
  reconcile?: VerdictReconciler | undefined;
}): AdjudicationTailHooks {
  const [opts, retry] = [i.options ?? {}, i.retry ?? (() => "")];
  const env = i.env ?? {};
  return {
    adjudications: (eff, turn, seen): AdjudicationDisposition[] | string =>
      !i.adjudicate
        ? []
        : prepareAdjudications({
            values: i.adjudicateValues ?? [""],
            row: eff,
            previous: turn.previous,
            options: opts,
            snapshot: seen,
            authors: turn.implementers,
            retry,
            git: reviewGit(spawnUtf8Exec, {
              cwd: i.repoDir ?? ".",
              env,
              keepEnv: Object.keys(env),
              timeoutMs: 5_000,
            }),
          }),
    prepareEmitAdjudications: (eff, outcomes, prev, now): Emission =>
      buildAdjudicationEmission(
        eff,
        outcomes,
        prev,
        opts,
        now,
        i.ledgerPath === undefined ? [] : readAdjudicationRows(i.ledgerPath),
        i.reconcile,
      ),
  };
}
