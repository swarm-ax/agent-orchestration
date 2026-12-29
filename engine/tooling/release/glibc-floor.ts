import { execFileSync } from "node:child_process";
import { join } from "node:path";

import { GLIBC_FLOORS } from "../native-build-targets.ts";

const NEEDS_HEADER = /^Version needs section /mu;
const GLIBC_NAME = /\bName: (GLIBC_\S+)/gu;
const VERSION = /^GLIBC_\d+\.\d+(?:\.\d+)?$/u;

function compare(left: string, right: string): number {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function checkGlibcFloor(readelf: string, floor: string): string {
  const start = readelf.search(NEEDS_HEADER);
  const names = start === -1 ? [] : Array.from(readelf.slice(start).matchAll(GLIBC_NAME));
  let highest = "";
  for (const [, name = ""] of names) {
    if (!VERSION.test(name)) throw new Error(`unsupported glibc requirement ${name}`);
    const version = name.slice("GLIBC_".length);
    if (highest === "" || compare(version, highest) > 0) highest = version;
  }
  if (highest === "") throw new Error("no GLIBC_ versions in the ELF version needs section");
  if (compare(highest, floor) > 0)
    throw new Error(`requires GLIBC_${highest}, above the declared floor ${floor}`);
  return highest;
}

if (import.meta.main) {
  const [dir] = process.argv.slice(2);
  if (dir === undefined || process.argv.length !== 3)
    throw new Error("usage: node engine/tooling/release/glibc-floor.ts <asset directory>");
  for (const [target, floor] of Object.entries(GLIBC_FLOORS)) {
    const path = join(dir, `agent-orchestration-${target}`);
    try {
      const versions = execFileSync("readelf", ["--wide", "--version-info", "--", path], {
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C" },
      });
      console.log(`${target}: requires GLIBC_${checkGlibcFloor(versions, floor)} (floor ${floor})`);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.error(
        `${target}: ${detail}; action: inspect readelf -WV ${path} and rebuild with the declared glibc ABI`,
      );
      process.exitCode = 1;
    }
  }
}
