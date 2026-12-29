import { isUtf8 } from "node:buffer";
import { closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";

import { lstrip } from "../core/yaml.ts";
import { casefold } from "../plan-catalog/states.ts";
import {
  parseAvailableFileContent,
  type DiscoveryProvider,
  type ParsedAvailableFile,
} from "./discovery.ts";

const LIMIT = 1024 * 1024;
const unsupported = (reason: string): ParsedAvailableFile => ({ ok: false, reason, defer: true });

const stat = (path: string) => statSync(path, { bigint: true });
type Stamp = ReturnType<typeof stat>;
const same = (a: Stamp, b: Stamp): boolean =>
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.size === b.size &&
  a.mtimeNs === b.mtimeNs &&
  a.ctimeNs === b.ctimeNs;

function readStableBytes(fd: number, path: string, expected: Stamp): Buffer | undefined {
  const before = fstatSync(fd, { bigint: true });
  if (!same(expected, before)) return undefined;
  const buf = Buffer.alloc(Number(before.size) + 1);
  const offset = readSync(fd, buf, 0, buf.length, null);
  if (
    offset !== Number(before.size) ||
    !same(before, fstatSync(fd, { bigint: true })) ||
    !same(before, stat(path))
  )
    return undefined;
  return buf.subarray(0, offset);
}

export function readAvailableSnapshot(raw: string, cwd: string): ParsedAvailableFile {
  const label = lstrip(raw.slice(1));
  const unreadable = { ok: false, reason: label || "@" } as const;
  if (!label) return unreadable;
  if (!isAbsolute(cwd)) return unsupported("discovery needs absolute caller cwd");
  const path = isAbsolute(label) ? label : `${cwd}/${label}`;
  let fd: number | undefined;
  let opened = false;
  let bytes: Buffer;
  try {
    const expected = stat(path);
    if (expected.isDirectory()) return unreadable;
    if (!expected.isFile() || expected.size > LIMIT)
      return unsupported("unsupported discovery file type or size");
    opened = true;
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const stable = readStableBytes(fd, path, expected);
    if (stable === undefined) return unsupported("discovery file changed during read");
    bytes = stable;
  } catch (error) {
    if (opened && error instanceof Error && "code" in error && error.code === "ENOENT")
      return unsupported("discovery file disappeared during read");
    return unreadable;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  if (!isUtf8(bytes)) return unreadable;
  const parsed = parseAvailableFileContent(label, bytes.toString("utf8"), true);
  if (parsed.ok && parsed.providers !== undefined && ambiguous(parsed.providers))
    return unsupported("capabilities JSON has ambiguous provider identity");
  return parsed;
}

function ambiguous(providers: readonly DiscoveryProvider[]): boolean {
  const keys = providers.map(({ id }) => casefold(id));
  return (
    new Set(keys).size !== keys.length ||
    providers.some(
      ({ id, models }) => id.includes(":") || [id, ...models].some((part) => part.includes(",")),
    )
  );
}
