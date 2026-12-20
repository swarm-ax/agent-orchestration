import { open, readFile, writeFile } from "node:fs/promises";

import { pythonRegex } from "../parity/regex.ts";
import { sanitizeTrace, MAX_TRACE_BYTES, MAX_TRACE_LINES } from "./sanitize.ts";
import { compareReplay, formatParitySummary, MAX_DIFFS, type ReplayRow } from "./shadow.ts";
const help = `Usage: replay sanitize [--in FILE] [--out FILE] [--private-terms FILE] [--max-bytes N] [--max-lines N]
       replay compare --baseline FILE --candidate FILE [--max-diffs N] [--format json|markdown]
Defaults: stdin, stdout, no private terms, max bytes ${MAX_TRACE_BYTES}, max lines ${MAX_TRACE_LINES}, max diffs ${MAX_DIFFS}, format json. Each option overrides its default.\n`;
function parse(args: string[], allowed: string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i] ?? "",
      value = args[i + 1];
    if (
      !allowed.includes(key) ||
      Object.hasOwn(flags, key) ||
      value === undefined ||
      value === "" ||
      value.startsWith("--")
    )
      throw new Error("Invalid arguments");
    flags[key] = value;
  }
  return flags;
}
function number(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!pythonRegex(String.raw`\A[0-9]+\Z`).test(value) || !Number.isSafeInteger(Number(value)))
    throw new Error("Invalid limit");
  return Number(value);
}
async function bounded(path: string | undefined, limit: number): Promise<string> {
  const file = path !== undefined ? await open(path, "r") : undefined;
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    if (file) {
      const buffer = Buffer.alloc(Math.min(limit + 1, 65536));
      for (;;) {
        const { bytesRead } = await file.read(
          buffer,
          0,
          Math.min(buffer.length, limit + 1 - size),
          null,
        );
        if (!bytesRead) break;
        size += bytesRead;
        if (size > limit) throw new Error("Trace byte limit exceeded");
        chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
      }
    } else {
      for await (const chunk of process.stdin) {
        const data = Buffer.from(chunk as Uint8Array);
        size += data.length;
        if (size > limit) throw new Error("Trace byte limit exceeded");
        chunks.push(data);
      }
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    await file?.close();
  }
}
async function main(): Promise<number> {
  const [command, ...args] = process.argv.slice(2);
  if (command === "--help" || command === "help") {
    process.stdout.write(help);
    return 0;
  }
  if (command === "sanitize") {
    const flags = parse(args, ["--in", "--out", "--private-terms", "--max-bytes", "--max-lines"]);
    const input = await bounded(flags["--in"], number(flags["--max-bytes"], MAX_TRACE_BYTES));
    const terms =
      flags["--private-terms"] !== undefined
        ? (await readFile(flags["--private-terms"], "utf8"))
            .split("\n")
            .map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line))
            .filter(Boolean)
        : [];
    const result = sanitizeTrace(input, {
      maxBytes: number(flags["--max-bytes"], MAX_TRACE_BYTES),
      maxLines: number(flags["--max-lines"], MAX_TRACE_LINES),
      privateTerms: terms,
    });
    if (flags["--out"] !== undefined) await writeFile(flags["--out"], result.jsonl);
    else process.stdout.write(result.jsonl);
    process.stderr.write(`dropped_rows: ${result.dropped_rows}\n`);
    return 0;
  }
  if (command === "compare") {
    const flags = parse(args, ["--baseline", "--candidate", "--max-diffs", "--format"]);
    if (
      flags["--baseline"] === undefined ||
      flags["--candidate"] === undefined ||
      !["json", "markdown"].includes(flags["--format"] ?? "json")
    )
      throw new Error("Invalid arguments");
    const readRows = async (path: string): Promise<ReplayRow[]> =>
      (await readFile(path, "utf8"))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as ReplayRow);
    const result = compareReplay(
      await readRows(flags["--baseline"]),
      await readRows(flags["--candidate"]),
      number(flags["--max-diffs"], MAX_DIFFS),
    );
    process.stdout.write(
      flags["--format"] === "markdown"
        ? formatParitySummary(result)
        : `${JSON.stringify(result)}\n`,
    );
    return result.status === "ok" ? 0 : 1;
  }
  throw new Error("Invalid command");
}
try {
  process.exitCode = await main();
} catch (error) {
  const message = error instanceof Error ? error.message : "Invalid input";
  process.stderr.write(
    `${message.startsWith("Private terms matched:") ? message : "Invalid usage or input"}\n`,
  );
  process.exitCode = message.startsWith("Private terms matched:") ? 1 : 2;
}
