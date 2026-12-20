import { isDeepStrictEqual } from "node:util";

import { planAutoHeal } from "./auto-heal.ts";
import type { AutoHealPlan, FetchAction } from "./auto-heal.ts";
import { executeDag } from "./dag.ts";
import type { DagJournal, DagObject, DagResult, DagRunner, DagSpec, DagStep } from "./dag.ts";

type Checkpoint = NonNullable<ReturnType<DagJournal["get"]>>;
type MaybePromise<T> = T | Promise<T>;
type StepContext = Parameters<DagRunner>[2];

export type PipeJournalState = {
  spec: DagSpec;
  checkpoints: [string, Checkpoint][];
};

/** Atomically replace the snapshot on save. Serialize owners of a key across processes. */
export type PipeJournal = {
  get(key: string): MaybePromise<PipeJournalState | undefined>;
  save(key: string, state: PipeJournalState): MaybePromise<void>;
};

export type PipeOptions = {
  /** Use the context key, step ID, and iteration to deduplicate retried side effects. */
  executeStep(
    step: DagStep,
    resolvedArgs: DagObject,
    context: StepContext,
  ): MaybePromise<DagObject>;
  idempotencyKey: string;
  journal?: PipeJournal;
  maxOutputBytes?: number;
};

const snapshots = new Map<string, PipeJournalState>();
const memoryJournal: PipeJournal = {
  get: (key) => snapshots.get(key),
  save(key, state) {
    snapshots.set(key, state);
  },
};
const activeRuns = new WeakMap<PipeJournal, Set<string>>();

class CheckpointJournal extends Map<string, Checkpoint> {
  pending = Promise.resolve();
  readonly #save: (checkpoints: PipeJournalState["checkpoints"]) => MaybePromise<void>;

  constructor(
    checkpoints: PipeJournalState["checkpoints"],
    save: (checkpoints: PipeJournalState["checkpoints"]) => MaybePromise<void>,
  ) {
    super();
    this.#save = save;
    for (const [key, record] of checkpoints) super.set(key, record);
  }

  override set(key: string, record: Checkpoint): this {
    if (record.result.status === "skipped" && record.result.reason === "failure") return this;
    super.set(key, record);
    const snapshot = structuredClone([...this]);
    this.pending = this.pending.then(() => this.#save(snapshot));
    // A write can reject before the DAG reaches its next checkpoint barrier.
    void this.pending.catch(() => undefined);
    return this;
  }
}

function wellFormedProjection(result: DagResult): DagResult {
  const json = JSON.stringify(result, (_key, value: unknown) =>
    typeof value === "string" ? value.toWellFormed() : value,
  );
  return JSON.parse(json) as DagResult;
}

export async function runPipe(spec: DagSpec, options: PipeOptions): Promise<DagResult> {
  const { idempotencyKey, journal = memoryJournal, maxOutputBytes } = options;
  if (idempotencyKey.length === 0) throw new Error("A pipe requires a nonempty idempotencyKey");
  const active = activeRuns.get(journal) ?? new Set<string>();
  if (active.has(idempotencyKey)) throw new Error("This journal key is already running");
  active.add(idempotencyKey);
  activeRuns.set(journal, active);
  try {
    const input = structuredClone(spec);
    const saved = await journal.get(idempotencyKey);
    if (saved && !isDeepStrictEqual(saved.spec, input)) {
      throw new Error("This journal key already belongs to a different pipe spec");
    }
    const checkpoints = new CheckpointJournal(
      structuredClone(saved?.checkpoints ?? []),
      (records) =>
        journal.save(idempotencyKey, { spec: structuredClone(input), checkpoints: records }),
    );
    const steps = new Map(input.steps.map((step) => [step.id, step]));
    const run: DagRunner = async (_operation, args, context) => {
      await checkpoints.pending;
      const step = steps.get(context.stepId);
      if (!step) throw new Error(`Unknown pipe step: ${context.stepId}`);
      return options.executeStep(step, args, context);
    };
    const result = await executeDag(input, run, {
      idempotencyKey,
      journal: checkpoints,
      ...(maxOutputBytes === undefined ? {} : { maxOutputBytes }),
    });
    await checkpoints.pending;
    return wellFormedProjection(result);
  } finally {
    active.delete(idempotencyKey);
  }
}

type RunGit = (command: readonly string[]) => MaybePromise<void>;
type Repair = { target: string; reason: string; action: string };
type AutoHealResult = { healed: string[]; failed: string[]; repairs: Repair[] };

function readOnlyCommand({ sha, command }: FetchAction): readonly string[] | undefined {
  if (typeof sha !== "string") return undefined;
  const canonical = planAutoHeal({ missingShas: [sha] }).healed[0]?.command;
  if (canonical?.at(-1) !== sha || !isDeepStrictEqual(command, canonical)) return undefined;
  return [
    ...canonical.slice(0, 2),
    "--no-write-fetch-head",
    "--no-auto-maintenance",
    ...canonical.slice(2),
  ];
}

/** The Git adapter rejects or throws if the subprocess fails. */
export async function executeAutoHealFetch(
  plan: AutoHealPlan,
  runGit: RunGit,
): Promise<AutoHealResult> {
  const healed: string[] = [];
  const failed: string[] = [];
  const repairs = plan.repairs.map(({ code, repair }) => ({
    target: "preflight",
    reason: code,
    action: repair,
  }));
  for (const fetch of plan.healed) {
    const command = readOnlyCommand(fetch);
    if (!command) {
      failed.push(fetch.sha);
      repairs.push({
        target: fetch.sha,
        reason: "unsafe-fetch",
        action: "Rebuild the fetch plan from a hexadecimal commit SHA.",
      });
      continue;
    }
    try {
      await runGit(command);
      healed.push(fetch.sha);
    } catch (error) {
      failed.push(fetch.sha);
      repairs.push({
        target: fetch.sha,
        reason: error instanceof Error ? error.message : String(error),
        action: "Check that origin can serve this commit and retry preflight.",
      });
    }
  }
  return { healed, failed, repairs };
}
