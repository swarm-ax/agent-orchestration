import * as fs from "node:fs";

import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { pyJoin } from "../shared/paths.ts";
import { probeAccountSetting, probeCaller } from "./probe-paths.ts";
import * as sampler from "./probe-sampler-common.ts";

const CHUNK = 65_536;
const DAY = 86_400_000;
const DECIMAL = pythonRegex(String.raw`^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?\Z`);
const INTEGER = pythonRegex(String.raw`^[+-]?\d+\Z`);
const UNDERSCORE = pythonRegex(String.raw`(?<=\d)_(?=\d)`, "g");

function decimal(value: unknown, integer = false): number {
  if (typeof value === "number" || typeof value === "boolean") return Number(value);
  if (typeof value !== "string") return NaN;
  const text = strip(value).replace(UNDERSCORE, "");
  return (integer ? INTEGER : DECIMAL).test(text) ? Number(text) : NaN;
}

function windowName(minutes: unknown): string | undefined {
  if (minutes === null || minutes === undefined) return "unknown";
  const m = Math.trunc(decimal(minutes, true));
  if (!Number.isFinite(m)) return undefined;
  if (m >= 1440 && m % 1440 === 0) return `${m / 1440}d`;
  if (m >= 60 && m % 60 === 0) return `${m / 60}h`;
  return `${m}m`;
}

function* reverseLines(path: string): Generator<string> {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return;
    const buffer = Buffer.alloc(CHUNK);
    const carry: Buffer[] = [];
    for (let pos = stat.size; pos > 0;) {
      const size = Math.min(CHUNK, pos);
      pos -= size;
      let end = fs.readSync(fd, buffer, 0, size, pos);
      for (let i = end - 1; i >= 0; i--) {
        if (buffer[i] !== 10) continue;
        const tail = buffer.subarray(i + 1, end);
        yield (carry.length ? Buffer.concat([tail, ...carry.reverse()]) : tail).toString("utf8");
        carry.length = 0;
        end = i;
      }
      if (end > 0) carry.push(Buffer.from(buffer.subarray(0, end)));
    }
    if (carry.length) yield Buffer.concat(carry.reverse()).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function rateEvent(line: string, now: sampler.ProbeNow) {
  if (!line.includes("token_count") || !line.includes("rate_limits")) return undefined;
  const value = sampler.readJson(line);
  if (!sampler.isRecord(value)) return undefined;
  const payload = value.payload;
  if (!sampler.isRecord(payload) || payload.type !== "token_count") return undefined;
  const limits = payload.rate_limits;
  const at = sampler.sampleTime(value.timestamp, now);
  if (!sampler.isRecord(limits) || at === undefined || Number.isNaN(at)) return undefined;
  return { limits, at };
}

function readWindow(
  w: unknown,
  now: sampler.ProbeNow,
): sampler.UsageWindow | "expired" | undefined {
  if (!sampler.isRecord(w) || w.used_percent === undefined || w.used_percent === null)
    return undefined;
  const r = w.resets_at;
  const reset =
    typeof r === "number" || typeof r === "boolean"
      ? sampler.utcEpoch(Number(r) * 1000)
      : sampler.sampleTime(r, now);
  if (Number.isNaN(reset)) return undefined;
  if (reset !== undefined && reset <= now.ms) return "expired";
  const pct = decimal(w.used_percent);
  const window = windowName(w.window_minutes);
  if (!Number.isFinite(pct) || window === undefined) return undefined;
  const resets_at = reset === undefined ? null : sampler.utcSeconds(reset);
  return { used_percent: pct, window, resets_at };
}

type Latest = { at: number; active: sampler.UsageWindow[] };

function latestIn(path: string, now: sampler.ProbeNow): Latest | "expired" | undefined {
  try {
    for (const line of reverseLines(path)) {
      const event = rateEvent(line, now);
      if (!event) continue;
      const windows = [event.limits.primary, event.limits.secondary].map((w) => readWindow(w, now));
      const active = windows.filter((w) => w !== undefined && w !== "expired");
      if (active.length) return { at: event.at, active };
      if (windows.includes("expired")) return "expired";
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === undefined) throw err;
  }
  return undefined;
}

function rolloutPaths(sessions: string, now: sampler.ProbeNow): string[] {
  const days = new Set<string>();
  for (const ref of [now.ms, now.ms + now.offsetMinutes * 60_000]) {
    for (const delta of [0, DAY]) {
      days.add(new Date(ref - delta).toISOString().slice(0, 10).replaceAll("-", "/"));
    }
  }
  const paths: string[] = [];
  for (const day of [...days].sort()) {
    const dir = pyJoin(sessions, day);
    try {
      for (const name of fs.readdirSync(dir)) {
        if (name.startsWith("rollout-") && name.endsWith(".jsonl")) paths.push(pyJoin(dir, name));
      }
    } catch {
      // The day may have no sessions.
    }
  }
  return paths;
}

function newestRollout(paths: string[], now: sampler.ProbeNow): Latest | "expired" | undefined {
  const candidates = paths.flatMap((path) => {
    try {
      return [{ path, mtime: fs.statSync(path, { bigint: true }).mtimeNs }];
    } catch {
      return [];
    }
  });
  candidates.sort((a, b) => (a.mtime > b.mtime ? -1 : Number(a.mtime < b.mtime)));
  let best: Latest | undefined;
  let expired = false;
  for (const { path, mtime } of candidates) {
    if (best && Number(mtime) / 1e6 < best.at - 60_000) break;
    const found = latestIn(path, now);
    if (found === "expired") expired = true;
    else if (found && (!best || found.at > best.at)) best = found;
  }
  return best ?? (expired ? "expired" : undefined);
}

export function probeCodex(
  cfg: sampler.ProbeConfig,
  now: sampler.ProbeNow,
  context: sampler.ProbeSamplerContext,
  env: sampler.Env = context.cwd === undefined ? process.env : {},
): sampler.ProbeSampleOutcome {
  const home =
    context.accountPath ??
    probeCaller(context.cwd ?? process.cwd(), env, { kind: "unknown" }).userPath(
      probeAccountSetting("codex", cfg.codex_home, env),
    );
  const display = pyJoin(home.shown, "sessions");
  const sessions = pyJoin(home.raw, "sessions");
  try {
    if (!fs.statSync(sessions).isDirectory())
      return sampler.unverified(`no sessions dir at ${display}`);
  } catch {
    return sampler.unverified(`no sessions dir at ${display}`);
  }
  const paths = rolloutPaths(sessions, now);
  if (!paths.length) return sampler.unverified("no rollout logs for today/yesterday");
  const latest = newestRollout(paths, now);
  if (latest === "expired") return { ok: true, result: sampler.resetSample() };
  if (!latest) return sampler.unverified("no active rate-limit window in today/yesterday logs");
  return { ok: true, result: sampler.usageSample(latest.active, latest.at) };
}
