import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  renameSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { targets, type Target } from "./native-build-targets.ts";

type Arch = "x64" | "arm64";

export function compileExchange(arch: Arch): { base64: string; sha256: string } {
  const dir = mkdtempSync(join(tmpdir(), "ao-zig-"));
  try {
    const out = join(dir, "exchange");
    const source = join(import.meta.dirname, "cross/exchange.zig");
    execFileSync("zig", [
      "build-exe",
      source,
      "-target",
      targets[`linux-${arch}-musl`],
      "-O",
      "ReleaseSmall",
      "-static",
      "-fstrip",
      "-fsingle-threaded",
      `-femit-bin=${out}`,
    ]);
    const bytes = readFileSync(out);
    return {
      base64: bytes.toString("base64"),
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function registration(arch: Arch): string {
  const { base64, sha256 } = compileExchange(arch);
  return `registerExchange("${arch}","${base64}","${sha256}");\n`;
}

export function exchangeEntry(state: string, target: Target, entry: string): string {
  if (!target.startsWith("linux-")) return entry;
  const arch = target.startsWith("linux-x64-") ? "x64" : "arm64";
  const code = registration(arch);
  const key = createHash("sha256").update(resolve(entry)).update(code).digest("hex");
  const root = join(state, "exchange-" + key);
  const path = join(root, "entry.ts");
  if (existsSync(path)) return path;
  const dir = mkdtempSync(join(state, "exchange-"));
  try {
    for (const name of ["package.json", "tsconfig.json", "node_modules"])
      symlinkSync(resolve(name), join(dir, name));
    const source = JSON.stringify(resolve("src/atomic-exchange.ts"));
    writeFileSync(join(dir, "register.ts"), `import { registerExchange } from ${source};\n` + code);
    writeFileSync(
      join(dir, "entry.ts"),
      `import "./register.ts";\nimport ${JSON.stringify(resolve(entry))};\n`,
    );
    renameSync(dir, root);
  } catch (error) {
    if (!existsSync(path)) throw error;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return path;
}
