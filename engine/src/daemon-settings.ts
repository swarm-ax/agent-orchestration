import { createHash, randomUUID } from "node:crypto";
import { readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";

import { assets } from "./assets-path.ts";
import { record } from "./contracts.ts";
import { preference } from "./core/assets.ts";
import { parseYaml } from "./core/yaml.ts";
import type { YamlValue } from "./core/yaml.ts";
import { socketPath } from "./daemon-path.ts";
import { pythonRegex } from "./parity/regex.ts";

export type Settings = {
  enabled: boolean;
  idle: number;
  capacity: number;
  delay: number;
  durable: boolean;
  port?: number;
};

function withPort(settings: Settings, value: unknown): Settings {
  if (value !== undefined && value !== null) settings.port = typeof value === "number" ? value : -1;
  return settings;
}

function cacheKey(input: string) {
  const stat = statSync(assets(), { bigint: true });
  // Bind the snapshot to the bytes read even if the path changed before stat.
  return [
    "groups-v1",
    String(stat.dev),
    String(stat.ino),
    String(stat.size),
    String(stat.mtimeNs),
    String(stat.ctimeNs),
    createHash("sha256").update(input).digest("hex"),
  ].join(":");
}

function cached(key: string): Settings | undefined {
  try {
    const data: unknown = JSON.parse(readFileSync(socketPath() + ".settings", "utf8"));
    if (
      record(data) &&
      data.key === key &&
      typeof data.enabled === "boolean" &&
      typeof data.delay === "number" &&
      Number.isInteger(data.delay) &&
      data.delay >= 0 &&
      data.delay <= 25 &&
      typeof data.durable === "boolean" &&
      typeof data.capacity === "number" &&
      typeof data.idle === "number"
    )
      return withPort(
        {
          enabled: data.enabled,
          capacity: data.capacity,
          delay: data.delay,
          durable: data.durable,
          idle: data.idle,
        },
        data.port,
      );
  } catch {
    // A missing or unusable cache is a cold start.
  }
  return undefined;
}

function remember(key: string, value: Settings) {
  try {
    const path = socketPath() + ".settings";
    const temp = path + "." + randomUUID();
    writeFileSync(
      temp,
      JSON.stringify({
        key,
        enabled: value.enabled,
        idle: value.idle,
        capacity: value.capacity,
        delay: value.delay,
        durable: value.durable,
        port: value.port,
      }),
      { mode: 0o600, flag: "wx" },
    );
    try {
      renameSync(temp, path);
    } catch {
      unlinkSync(temp);
    }
  } catch {
    // Cache writes are optional on read-only runtime directories.
  }
}

const digit = pythonRegex(String.raw`\d`);
const negativeZeroSign = pythonRegex(String.raw`-(?=0+(?![0-9.]))`);

// Each script encodes 0 to 9 contiguously from its zero, so a decimal digit's value is its
// offset in the run of digit code points, modulo 10.
function asciiDigit(char: string): string {
  const code = char.codePointAt(0) ?? 0;
  let start = code;
  while (digit.test(String.fromCodePoint(start - 1))) start--;
  return String((code - start) % 10);
}

// Python reads every Unicode decimal digit and has no negative integer zero; the assets parser
// reads ASCII digits and keeps the sign. Rewriting the text is safe for these settings: none of
// them compares a string that holds digits, and a quoted numeral stays a string.
function pythonNumerals(input: string): string {
  const ascii = Array.from(input, (char) => (digit.test(char) ? asciiDigit(char) : char)).join("");
  return ascii.split(negativeZeroSign).join("");
}

// Matches daemon_settings in orch_assets.py: a default applies only when a key is absent,
// so an explicit empty value stays null.
function daemonPreferences(input: string): (name: string, fallback?: YamlValue) => YamlValue {
  const root = parseYaml(pythonNumerals(input));
  return (name, fallback = null) => {
    const found = root instanceof Map ? preference(root, "daemon." + name) : undefined;
    return found === undefined ? fallback : found;
  };
}

export function parsedSettings(input: string): Settings {
  const key = cacheKey(input);
  const hit = cached(key);
  if (hit) return hit;
  const daemon = daemonPreferences(input);
  const mode = daemon("mode", "off");
  const idle = daemon("idle_exit_seconds", 1800);
  const capacity = daemon("event_capacity", 4096);
  const delay = daemon("group_commit_ms", 2);
  const durability = daemon("durability", "off");
  const value = withPort(
    {
      enabled: mode === "auto" || mode === "on",
      delay: typeof delay === "number" ? delay : -1,
      durable: durability === "on",
      capacity: typeof capacity === "number" ? capacity : -1,
      idle: typeof idle === "number" ? idle : Number.NaN,
    },
    daemon("http_port"),
  );
  if (durability !== "on" && durability !== "off")
    throw new Error("Invalid durability; action: set preferences.daemon.durability to off or on");
  if (!Number.isInteger(value.delay) || value.delay < 0 || value.delay > 25)
    throw new Error(
      "Invalid delay; action: set preferences.daemon.group_commit_ms to an integer from 0 to 25",
    );
  remember(key, value);
  return value;
}
