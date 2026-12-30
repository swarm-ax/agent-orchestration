import { lstatSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { resolve } from "node:path";

import { briefStream } from "../brief.ts";
import { expandUser, pyJoin } from "../commands/shared/paths.ts";
import { pyRepr } from "../core/entry.ts";
import { loadCatalog } from "../reviewer-selection/entry.ts";
import { skillFile } from "../skill-dir.ts";
import { shellQuote } from "./pycompat.ts";
import { action, deferNow, type DispatchEnv, type DispatchResult, handled } from "./result.ts";

function absent(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

export function missingSpecFile(spec: string, base: string, env: DispatchEnv): boolean {
  if (
    ![spec, `${base}.payload.json`, `${base}.payload.txt`].every((p) => absent(resolve(env.cwd, p)))
  )
    return false;
  try {
    loadCatalog(skillFile("catalog.yaml"), env.assetsPath);
  } catch {
    return false;
  }
  return true;
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
export const repairBriefEngine = "restore the matching brief engine and rerun launch";
/** The item label as a compiled brief prints it, quoted as `shlex.quote` does. */
export const briefRef = (ref: string): string => shellQuote(ref);

/** Pathlib keeps parent segments and preserves exactly two leading slashes. */
function briefPath(text: string): string {
  const root =
    text.startsWith("//") && !text.startsWith("///") ? "//" : text.startsWith("/") ? "/" : "";
  const parts = text.split("/").filter((part) => part !== "" && part !== ".");
  return root + parts.join("/") || ".";
}

function isContinuation(byte: number, start: number | undefined): boolean {
  const min = start === 0xe0 ? 0xa0 : start === 0xf0 ? 0x90 : 0x80;
  const max = start === 0xed ? 0x9f : start === 0xf4 ? 0x8f : 0xbf;
  return byte >= min && byte <= max;
}

// The fatal decoder confirms there is an invalid sequence. Locate it to match UnicodeDecodeError.
function invalidUtf8(bytes: Buffer): string {
  for (let at = 0; at < bytes.length;) {
    const start = bytes[at] ?? 0;
    if (start < 0x80) {
      at++;
      continue;
    }
    const width = start < 0xe0 ? 2 : start < 0xf0 ? 3 : 4;
    let end = at + 1;
    let why = "invalid start byte";
    if (start >= 0xc2 && start <= 0xf4) {
      why = "invalid continuation byte";
      for (; end < at + width; end++) {
        const next = bytes[end];
        if (next === undefined) {
          why = "unexpected end of data";
          break;
        }
        if (!isContinuation(next, end === at + 1 ? start : undefined)) break;
      }
      if (end === at + width) {
        at = end;
        continue;
      }
    }
    const location =
      end === at + 1
        ? `byte 0x${start.toString(16)} in position ${at}`
        : `bytes in position ${at}-${end - 1}`;
    return `'utf-8' codec can't decode ${location}: ${why}`;
  }
  return repairBriefEngine;
}

export function checkBriefFile(
  file: string,
  role: string | undefined,
  spec: string | undefined,
  env: DispatchEnv,
): DispatchResult {
  if (spec !== undefined)
    return handled(1, [action("run launch --check-brief FILE [--brief-role ROLE] by itself")]);
  const normalized = briefPath(file);
  const home = env.env?.HOME ?? (normalized.startsWith("~") ? userInfo().homedir : undefined);
  const path = expandUser(normalized, home);
  if (path === undefined) deferNow("home directory needs Python");
  const shown = briefPath(path);
  if (shown.includes("\0")) return handled(1, [action("embedded null byte")]);
  let bytes: Buffer;
  try {
    bytes = readFileSync(pyJoin(env.cwd, shown));
  } catch {
    return handled(1, [action("restore read access to the brief and rerun launch --check-brief")]);
  }
  let text: string;
  try {
    text = utf8.decode(bytes).replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  } catch {
    return handled(1, [action(invalidUtf8(bytes))]);
  }
  const reply = briefStream(JSON.stringify({ mode: "check", text, role }));
  if (!("missing" in reply))
    return handled(1, [action("error" in reply && reply.error ? reply.error : repairBriefEngine)]);
  if (reply.missing.length === 0) return handled(0, ["ok: brief fields present"]);
  const rerun = [
    "orch.py",
    "launch",
    "--check-brief",
    shown,
    ...(role === undefined ? [] : ["--brief-role", role]),
  ];
  return handled(1, [
    ...reply.missing.map((field) => `error: missing or empty ${field}`),
    action(`add these non-empty FIELD: blocks and run ${rerun.map(shellQuote).join(" ")}`),
  ]);
}

export function waitTable(): { text: string } | { error: string } {
  const file = skillFile("references/harnesses.md");
  try {
    const text = readFileSync(file, "utf8").replaceAll("\r\n", "\n").replaceAll("\r", "\n");
    return { text };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { error: `[Errno 2] No such file or directory: ${pyRepr(file)}` };
    return deferNow("compiled launch needs harness wait guidance");
  }
}
