import { readFileSync } from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import { abortGuard, evaluateGuard, guardPath, loadGuard, sealGuard } from "./guard.ts";
import { project, writePrivate } from "./projector.ts";
import { render } from "./render.ts";

type Options = Map<string, string[]>;
function parse(args: string[]): Options {
  const result: Options = new Map();
  while (args.length) {
    const flag = args.shift() ?? "";
    if (flag === "--mutation") {
      result.set(flag, ["true"]);
      continue;
    }
    if (!flag.startsWith("--") || !args.length || args[0]?.startsWith("--") === true)
      throw new Error(`Invalid option ${flag}.`);
    result.set(flag, [...(result.get(flag) ?? []), args.shift() ?? ""]);
  }
  return result;
}
function required(opts: Options, flag: string): string {
  const value = opts.get(flag)?.at(-1);
  if (value === undefined || value === "") throw new Error(`Missing ${flag}.`);
  return value;
}
function positive(opts: Options, flag: string): number | undefined {
  const raw = opts.get(flag)?.at(-1);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`Invalid ${flag}.`);
  return value;
}
export function main(argv: string[] = process.argv.slice(2)): number {
  const [command, ...args] = argv;
  if (command === undefined || !["render", "load", "check-guard", "abort"].includes(command)) {
    console.error("Unknown command.\naction: use render, load, check-guard or abort.");
    return 2;
  }
  let opts: Options;
  let root: string;
  let key: string;
  try {
    opts = parse(args);
    root = required(opts, "--state-root");
    key = required(opts, "--scope");
    guardPath(root, key);
  } catch (error) {
    console.error(`${String(error)}\naction: supply valid --scope and --state-root options.`);
    return 2;
  }
  try {
    if (command === "render") {
      const now = opts.get("--now")?.at(-1);
      const nowMs =
        now === undefined
          ? Date.now()
          : pythonRegex("^\\d+$").test(now)
            ? Number(now)
            : Date.parse(now);
      if (!Number.isFinite(nowMs)) throw new Error("Invalid --now.");
      const projection = project(opts.get("--session") ?? []);
      const handoffFile = opts.get("--handoff-file")?.at(-1);
      const base = {
        entries: projection.entries,
        standingFiles: opts.get("--standing-file") ?? [],
        handoff: handoffFile !== undefined ? readFileSync(handoffFile, "utf8") : "",
        nowMs,
        stateRoot: root,
        key,
      };
      const full = render({ ...base, inlineTokenLimit: Number.MAX_SAFE_INTEGER });
      const epoch = opts.has("--epoch") ? required(opts, "--epoch") : undefined;
      const tokenLimit = positive(opts, "--inline-token-limit");
      const charLimit = positive(opts, "--inline-char-limit");
      const result = render({
        ...base,
        ...(tokenLimit === undefined ? {} : { inlineTokenLimit: tokenLimit }),
        ...(charLimit === undefined ? {} : { inlineCharLimit: charLimit }),
      });
      if (epoch !== undefined && epoch !== "") {
        const path = join(root, "owner-stream", `${key}.handoff.md`);
        writePrivate(path, full.text);
        sealGuard(root, key, epoch, path, nowMs);
      }
      for (const warning of projection.warnings) console.error(warning);
      process.stdout.write(result.text);
      return 0;
    }
    const epoch = required(opts, "--epoch");
    if (command === "load") {
      process.stdout.write(loadGuard(root, key, epoch, Date.now()));
      return 0;
    }
    if (command === "abort") {
      abortGuard(root, key, epoch, Date.now());
      return 0;
    }
    const result = evaluateGuard(root, key, epoch, required(opts, "--action"), {
      isSubagent: process.env.AO_SUBAGENT === "1",
      isMutation: opts.has("--mutation"),
    });
    if (result.message !== undefined) console.error(result.message);
    return result.exitCode;
  } catch (error) {
    const message = String(error);
    console.error(
      `${message}${message.includes("action:") ? "" : "\naction: check the options and private files, then retry."}`,
    );
    return message.includes("Missing --") ? 2 : 1;
  }
}
