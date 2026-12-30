import {
  discountKey,
  epochOf,
  VERSION_WEIGHT,
  type Sample,
  type Dataset,
  type Fit,
} from "../outcomes/entry.ts";
import { Evidence, modelsById, severe } from "../outcomes/fit.ts";
import { append } from "../supervision/text.ts";
import type { calibrationInputs } from "./history-calibration-inputs.ts";

export { severe };

type Entry = { sample: Sample; weight: number; discounted: boolean; added: boolean };
type Change = { entry: Entry; at: number; order: number };

function nextBoundary(times: number[], version: number): number | undefined {
  let lo = 0,
    hi = times.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if ((times[mid] ?? Infinity) <= version) lo = mid + 1;
    else hi = mid;
  }
  return times[lo];
}

function queues(dataset: Dataset, models: ReturnType<typeof modelsById>) {
  const changes = new Map<string, number[]>();
  for (const [stamp, pool, id] of dataset.snapshots)
    append(changes, discountKey(pool, id), [stamp]);
  const versions: Change[] = [],
    epochs: Change[] = [],
    revisions: Change[] = [],
    observations: Change[] = [];
  for (const [sample, revert] of dataset.samples.toSorted(([a], [b]) => a.observed - b.observed)) {
    const entry: Entry = { sample, weight: 0, added: false, discounted: false };
    const version = sample.versionAt ?? sample.started;
    const key = discountKey(sample.provider, sample.model);
    const snapshot = nextBoundary(changes.get(key) ?? [], version);
    const epoch = epochOf(models.get(sample.model ?? "")?.get("prior_epoch"));
    if (snapshot !== undefined) versions.push({ entry, at: snapshot, order: version });
    if (epoch !== undefined && version < epoch) epochs.push({ entry, at: epoch, order: 0 });
    if (revert !== null) revisions.push({ entry, at: revert, order: 0 });
    observations.push({ entry, at: sample.observed, order: 0 });
  }
  return [versions, epochs, revisions, observations].map((queue) =>
    queue.sort((a, b) => a.at - b.at || a.order - b.order).reverse(),
  );
}

export function strictFolds(
  data: ReturnType<typeof calibrationInputs>,
  dataset: Dataset,
): (stamp: number) => Fit {
  const evidence = new Evidence(data.catalog, data.settings);
  const [versions = [], epochs = [], revisions = [], observations = []] = queues(
    dataset,
    modelsById(data.catalog),
  );
  let ref: number | undefined;
  let previous: number | undefined;
  const elapsed = (a: number, b: number) => (a - b) / 1_000_000 / 86400 / data.settings.halfLife;
  const pending = new Set<Entry>();
  const update = (entry: Entry, revert: boolean) => {
    if (!revert && entry.discounted) return;
    const old = entry.sample;
    if (revert) entry.sample = severe(old);
    else entry.discounted = true;
    if (!entry.added) return;
    const weight = revert ? entry.weight : entry.weight * VERSION_WEIGHT;
    evidence.replace(
      old,
      entry.weight,
      entry.sample,
      weight,
      entry.discounted && (!revert || old.state === null),
    );
    entry.weight = weight;
  };
  const rebase = (stamp: number, from: number): number => {
    if (elapsed(stamp, from) <= 256) return from;
    const factor = 2 ** -elapsed(stamp, from);
    evidence.decay(factor);
    for (const entry of pending) {
      entry.weight *= factor;
      if (entry.weight === 0) pending.delete(entry);
    }
    return stamp;
  };
  return (stamp) => {
    if (previous !== undefined && stamp < previous)
      throw new Error("IncrementalFold.advance requires non-decreasing timestamps");
    if (stamp === previous) return evidence;
    previous = stamp;
    ref = rebase(stamp, ref ?? stamp);
    while ((versions.at(-1)?.at ?? Infinity) < stamp)
      update((versions.pop() as Change).entry, false);
    while ((epochs.at(-1)?.at ?? Infinity) <= stamp) update((epochs.pop() as Change).entry, false);
    while ((revisions.at(-1)?.at ?? Infinity) < stamp)
      update((revisions.pop() as Change).entry, true);
    while ((observations.at(-1)?.at ?? Infinity) < stamp) {
      const { entry } = observations.pop() as Change;
      const { sample, discounted } = entry;
      entry.added = true;
      pending.add(entry);
      entry.weight = 2 ** elapsed(sample.observed, ref) * (discounted ? VERSION_WEIGHT : 1);
      evidence.add(sample, stamp, discounted ? stamp : undefined, ref);
    }
    evidence.scale = 2 ** -elapsed(stamp, ref);
    return evidence;
  };
}
