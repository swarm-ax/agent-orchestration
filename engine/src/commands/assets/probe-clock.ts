import { systemOffset } from "../../commands-ledger/report-clock.ts";
import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { instant, type ProductionTime } from "../prod-check/time.ts";
import { deferNow } from "../shared/result.ts";

type Env = Readonly<Record<string, string | undefined>>;
const YEAR = pythonRegex(String.raw`^[0-9]{4}`);

function normalize(text: string): string {
  return text.endsWith("Z") ? text.slice(0, -1) + "+00:00" : text;
}

export function probeTime(value: unknown, offsetMinutes: number): ProductionTime | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  return instant(normalize(strip(String(value))), () => Math.round(offsetMinutes * 60_000_000));
}

// Below 2^43 ms, adjacent microseconds remain distinct even in the sampler's number interface.
export function probeMillis(us: bigint): number {
  if (us % 1000n === 0n) return Number(us / 1000n);
  if (us <= -8796093022208000n || us >= 8796093022208000n)
    deferNow("probe instant exceeds microsecond resolution");
  return Number(us) / 1000;
}

export function historyTime(raw: unknown): bigint | undefined {
  if (typeof raw !== "string" && typeof raw !== "number") return undefined;
  return instant(String(raw).replaceAll("Z", "+00:00"), () => 0, false)?.micros;
}

export function inUtcRange(us: bigint): boolean {
  return us >= -62_135_596_800_000_000n && us < 253_402_300_800_000_000n;
}

type ProbeClock = {
  iso: string;
  seconds: string;
  now: { ms: number; offsetMinutes: number };
  wall: boolean;
  micros: bigint;
};

export function probeClock(raw: string | undefined, env: Env, at: Date): ProbeClock {
  const offset = systemOffset(env, at);
  if (offset === undefined || Math.abs(offset) >= 86400 || !Number.isFinite(at.getTime()))
    deferNow("probe needs a supported caller time zone");
  const text = strip(raw ?? "");
  const parsed = probeTime(text, offset / 60);
  if (!parsed && YEAR.test(text)) deferNow("invalid or unsupported probe date");
  const local = new Date(at.getTime() + offset * 1000);
  const time = parsed ?? probeTime(local.toISOString().slice(0, -1), offset / 60);
  if (!time || !inUtcRange(time.micros)) deferNow("invalid probe clock");
  const ms = probeMillis(time.micros);
  return {
    iso: time.iso,
    seconds: time.seconds,
    now: {
      ms,
      offsetMinutes: time.offsetMicros / 60_000_000,
    },
    wall: parsed === undefined,
    micros: time.micros,
  };
}

export function evidenceMicros(text: string): bigint {
  const time = instant(normalize(text), () => 0, false);
  if (!time) deferNow("ledger evidence timestamp needs Python");
  return time.micros;
}
