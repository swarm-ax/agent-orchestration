import { randomUUID } from "node:crypto";

import { preference, type YamlMap } from "../../core/entry.ts";
import { norm } from "../../reviewer-selection/entry.ts";
import { ledgerLines, type ReadFailure } from "../ledger/reader.ts";
import {
  deferralReason,
  deferNow,
  handled,
  isFinished,
  type CommandResult,
} from "../shared/result.ts";
import { runKey } from "../shared/run-id.ts";
import { resolvePoolId } from "./admit.ts";
import {
  appendLine,
  appendPreflight,
  hostLine,
  prepareLedger,
  rowLine,
  type LedgerEnvIn,
  type LP,
} from "./exhaust-ledger.ts";
import { resolveModelInfo, type Catalog } from "./exhaust-model.ts";
import { fmtOff, parseWinTime, sigTok, type Now } from "./exhaust-reset.ts";

const ACTION = "action: run select (or defer) and follow its action: line";
const EVENTS = ["capacity", "complete", "capacity-success"];
const text = (v: unknown): string => (typeof v === "string" ? v : "");
const modelSuffix = (v: string): string => v.slice(v.indexOf(":") + 1);
const minutes = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v > 0 && v <= 10080;
type Backoff = { until: string; step: number | null };

const history = (real: string) => ledgerLines(real, { events: EVENTS, fail: readFailure });
function readFailure(kind: ReadFailure, reason: string): never {
  if (kind !== "defer") throw new Error(reason);
  return deferNow(reason);
}

function decode(line: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function cooldown(
  p: LP,
  assets: YamlMap,
  cat: Catalog,
  provider: string,
  model: string,
  now: Now,
  run: string | undefined,
): Backoff {
  const pool = norm(resolvePoolId(assets, provider));
  const canonical = (id: string): string => {
    const raw = modelSuffix(id);
    const info = resolveModelInfo(cat, "", raw);
    return norm(info.amb ? raw : info.cid);
  };
  const key = canonical(model);
  const replayKey = runKey(run);
  let prior: Record<string, unknown> = {};
  let latest = -Infinity;
  for (const line of history(p.real)) {
    const row = decode(line.text);
    if (
      !EVENTS.includes(text(row.event)) ||
      typeof row.provider !== "string" ||
      typeof row.model !== "string"
    )
      continue;
    if (norm(resolvePoolId(assets, row.provider)) !== pool || canonical(row.model) !== key)
      continue;
    const until = parseWinTime(text(row.until), now);
    if (
      row.event === "capacity" &&
      replayKey !== undefined &&
      runKey(row.run_id) === replayKey &&
      until !== undefined &&
      until.ms > now.ms
    )
      return { until: until.ts, step: null };
    const ts = parseWinTime(text(row.ts), now)?.ms ?? Infinity;
    if (ts > now.ms || ts < latest) continue;
    if (row.event === "capacity") prior = row;
    else if (row.outcome === "ok" || row.outcome === "rework") prior = {};
    else continue;
    latest = ts;
  }
  return nextBackoff(assets, now, prior, now.ms - latest);
}

function nextBackoff(
  assets: YamlMap,
  now: Now,
  prior: Record<string, unknown>,
  age: number,
): Backoff {
  const decay = preference(assets, "capacity.decay_minutes");
  const recent = age <= (minutes(decay) ? decay : 60) * 60_000;
  const step = recent && Number.isInteger(prior.step) ? Math.max(-1, Number(prior.step)) : -1;
  const active = parseWinTime(text(prior.until), now);
  if (active !== undefined && active.ms > now.ms) return { until: active.ts, step };
  const given = preference(assets, "capacity.backoff_minutes");
  const valid = Array.isArray(given) ? given.filter(minutes) : [];
  const steps =
    valid.length > 0 && Array.isArray(given) && valid.length === given.length ? valid : [5, 10, 20];
  const next = Math.min(step + 1, steps.length - 1);
  return { until: fmtOff(now.ms + (steps[next] ?? 5) * 60_000, now.off), step: next };
}

export function runCapacity(
  assets: YamlMap,
  cat: Catalog,
  provider: string,
  vals: ReadonlyMap<string, string>,
  now: Now,
  env: LedgerEnvIn,
  [runId, generated]: [string, boolean],
  select?: (
    ledger: string,
    row?: Record<string, unknown>,
  ) => { rc: number; lines: string[]; text: string },
): CommandResult {
  const model = vals.get("--model");
  if (model === undefined)
    return handled(1, [
      "error: capacity failure requires the affected model",
      "action: rerun exhaust with --model <id> to hold only that model",
    ]);
  const colon = model.indexOf(":");
  if (colon >= 0 && norm(model.slice(0, colon)) !== norm(provider))
    return handled(1, [
      "action: pass a --model belonging to the specified provider and rerun exhaust",
    ]);
  const info = resolveModelInfo(cat, "", modelSuffix(model));
  if (info.amb) return handled(1, ["action: pass an unambiguous --model id and rerun exhaust"]);
  const p = prepareLedger(env, vals, now.ts, runId);
  appendPreflight(p.real);
  const run = vals.get("--run-id");
  const sig = `capacity:${sigTok(resolvePoolId(assets, provider))}:${sigTok(info.cid)}`;
  const candidate = (b: Backoff) => ({
    event: "capacity",
    ts: now.ts,
    provider,
    model: info.cid,
    step: b.step,
    until: b.until,
    run_id: run,
  });
  const preview = (b: Backoff) => select?.(p.real, b.step === null ? undefined : candidate(b));
  const expected = select && cooldown(p, assets, cat, provider, info.cid, now, run);
  const next = expected && preview(expected);
  let backoff: Backoff = { until: "", step: 0 };
  const effect = { entered: false };
  try {
    for (const _ of history(p.real)) {
      /* Validate the complete ledger before locking. */
    }
    const prepare = (): void => {
      effect.entered = true;
      const fresh = cooldown(p, assets, cat, provider, info.cid, now, run);
      if (expected && JSON.stringify([expected, next]) !== JSON.stringify([fresh, preview(fresh)]))
        throw new Error("capacity selection changed before append");
      backoff = fresh;
      if (backoff.step === null) throw new Error("capacity replay");
    };
    const line = (): string => {
      const rows = hostLine(p.env, (host_id) => {
        const seal = { host_id, skill_version: p.seal.version };
        return (
          rowLine({
            ...candidate(backoff),
            ...seal,
            idempotency_key: randomUUID().replaceAll("-", ""),
          }) +
          rowLine({ ...p.base, ...seal, idempotency_key: p.seal.key, signature: sig, note: sig })
        );
      });
      return typeof rows === "string" ? rows : rows();
    };
    appendLine(p.real, line, p.dur, prepare, undefined, p.at);
  } catch (error) {
    if (isFinished(error)) throw error;
    if (!effect.entered && deferralReason(error) !== undefined) throw error;
    if (backoff.step !== null)
      return handled(1, [
        `action: restore access to the ledger at ${vals.get("--ledger") ?? p.ledger} and rerun exhaust`,
      ]);
  }
  const msg = `${provider} (${info.cid}): capacity backoff until ${backoff.until}`;
  const out = generated ? [msg, `run-id: ${runId}`] : [msg];
  return handled(next?.rc ?? 0, [...out, ...(next?.lines ?? [ACTION])]);
}
