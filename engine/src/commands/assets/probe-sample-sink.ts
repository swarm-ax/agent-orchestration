import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

import { pythonRegex } from "../../parity/regex.ts";
import { floatRepr } from "../landing/forge/py-json.ts";
import * as store from "../ledger/store.ts";
import { skillVersion } from "../ops/usage-store.ts";
import { deferNow } from "../shared/result.ts";
import type { QuotaSampleSink } from "./probe-live.ts";
import * as s from "./probe-sampler-common.ts";

const TAIL_BYTES = 256 * 1024;
const TIME_ONLY = pythonRegex(String.raw`^\d{4}-\d{2}-\d{2}\Z`);
const WEEK_DATE = pythonRegex(String.raw`^\d{4}-?W\d{2}`);

function tail(path: string): Buffer {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return Buffer.alloc(0);
    throw err;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("quota history needs a regular ledger");
    const start = Math.max(0, stat.size - TAIL_BYTES - 1);
    const buf = Buffer.alloc(stat.size - start);
    const data = buf.subarray(0, readSync(fd, buf, 0, buf.length, start));
    return start === 0
      ? data
      : data.subarray(data.indexOf(10) < 0 ? data.length : data.indexOf(10) + 1);
  } finally {
    closeSync(fd);
  }
}

const scope = (row: s.ProbeConfig): string =>
  JSON.stringify([
    row.provider ?? null,
    row.group ?? null,
    row.window ?? null,
    row.informational === true,
  ]);

function timestamp(raw: unknown): number | undefined {
  if (typeof raw !== "string" || raw !== raw.trim()) return undefined;
  if (WEEK_DATE.test(raw)) deferNow("quota history ISO week date needs Python");
  return s.sampleTime(TIME_ONLY.test(raw) ? `${raw}T00:00:00` : raw, { ms: 0, offsetMinutes: 0 });
}

type Reading = { stamp: number; used: number; reset: unknown };

function priorReadings(path: string, pending: Set<string>): Map<string, Reading> {
  const found = new Map<string, Reading>();
  const data = tail(path);
  for (let end = data.length; end > 0 && pending.size > 0;) {
    const split = data.lastIndexOf(10, end - 1);
    const line = data.subarray(split + 1, end);
    end = split;
    if (!isUtf8(line)) continue;
    const row = s.readJson(line.toString("utf8"));
    if (
      !s.isRecord(row) ||
      row.event !== "quota-sample" ||
      typeof row.used_percent !== "number" ||
      !(row.used_percent >= 0 && row.used_percent <= 100)
    )
      continue;
    const key = scope(row);
    if (!pending.has(key)) continue;
    const stamp = timestamp(row.ts);
    if (stamp === undefined || Number.isNaN(stamp)) continue;
    found.set(key, { stamp, used: row.used_percent, reset: row.resets_at });
    pending.delete(key);
  }
  return found;
}

function scaledDecimal(value: number): bigint {
  const [coefficient = "", exponent = "0"] = value.toExponential().split("e");
  const point = coefficient.indexOf(".");
  const places = point < 0 ? 0 : coefficient.length - point - 1;
  return BigInt(coefficient.replace(".", "")) * 10n ** BigInt(324 + Number(exponent) - places);
}

function similar(old: Reading, used: number, reset: unknown, now: s.ProbeNow): boolean {
  const delta = scaledDecimal(used) - scaledDecimal(old.used);
  const limit = 2n * 10n ** 324n;
  if (delta <= -limit || delta >= limit) return false;
  const [left, right] = [s.sampleTime(old.reset, now), s.sampleTime(reset, now)];
  if (Number.isNaN(left) || Number.isNaN(right)) deferNow("quota history reset outside UTC range");
  return (
    left === right ||
    (left !== undefined && right !== undefined && Math.abs(left - right) <= 60_000)
  );
}

function eventLine(event: object): string {
  const fields = Object.entries(event).map(([key, value]: [string, unknown]) => {
    const encoded =
      typeof value === "number" && (!Number.isInteger(value) || Object.is(value, -0))
        ? floatRepr(value)
        : JSON.stringify(value);
    return `${JSON.stringify(key)}:${encoded}`;
  });
  const line = `{${fields.join(",")}}\n`;
  let ascii = "";
  for (let i = 0; i < line.length; i++) {
    const unit = line.charCodeAt(i);
    ascii += unit < 0x7f ? line.charAt(i) : `\\u${unit.toString(16).padStart(4, "0")}`;
  }
  return ascii;
}

export function appendQuotaSamples(
  ledger: string,
  samples: Parameters<QuotaSampleSink>[1],
  iso: string,
  min: number,
  env: s.Env = process.env,
): void {
  if (samples.length === 0) return;
  const stamp = timestamp(iso);
  const zone = iso.slice(-6);
  const offset =
    (zone.startsWith("-") ? -1 : 1) * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4)));
  if (stamp === undefined || Number.isNaN(stamp) || !Number.isFinite(offset))
    deferNow("quota sample clock needs Python");
  const now = { ms: stamp, offsetMinutes: offset };
  const real = store.ledgerPath(ledger, true);
  store.appendPreflight(real);
  const [version, host] = [skillVersion(), store.prepareHostId(env)];
  if (
    host.value === undefined &&
    (process.env.PATH ?? "/bin:/usr/bin").split(":").some((dir) => !dir.startsWith("/"))
  )
    deferNow("quota history host identity needs an absolute PATH");
  store.prepareLedgerDir(real);
  const linesOf = () => {
    store.ledgerPath(real, true);
    const seen = min
      ? priorReadings(real, new Set(samples.map(scope)))
      : new Map<string, Reading>();
    const host_id = host.ensure();
    const lines: string[] = [];
    for (const sample of samples) {
      const key = scope(sample);
      const previous = seen.get(key);
      const age = stamp - (previous?.stamp ?? Infinity);
      if (
        previous &&
        age >= 0 &&
        age < min * 60_000 &&
        similar(previous, sample.used_percent, sample.resets_at, now)
      )
        continue;
      const seal = {
        host_id,
        idempotency_key: randomUUID().replaceAll("-", ""),
        skill_version: version,
      };
      lines.push(eventLine({ event: "quota-sample", ts: iso, ...sample, ...seal }));
      seen.set(key, { stamp, used: sample.used_percent, reset: sample.resets_at });
    }
    return lines;
  };
  const ok = store.appendBestEffort(real, linesOf, store.ROTATE_BYTES);
  if (!ok) throw new Error("quota history could not be saved");
}
