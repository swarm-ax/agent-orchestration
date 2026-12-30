// Pure-TS test helpers for landing target and preflight tests (no Python or oracle imports).
import type { GitResult } from "../../core/git-exec.ts";
import type { YamlValue } from "../../core/yaml.ts";
import type { Git } from "../review/refs.ts";

export const sha = (char: string): string => char.repeat(40);

/** `[rc, output]` from `core._git`, raw stdout bytes, or `<undecodable>` for invalid UTF-8. */
export type GitAnswer = readonly [number, string] | readonly [number, Uint8Array] | "<undecodable>";
export type GitAnswers = Readonly<Record<string, GitAnswer>>;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: false });
const answerKey = (args: readonly string[]) => {
  if (args[0] === "diff") return "diff";
  if (args[0] === "rev-parse") return `rev-parse ${args.at(-1) ?? ""}`;
  return args.join(" ");
};

/** The fake `core._git`: what the cell answers for each read, `[128, fatal]` otherwise. */
export function fakeGit(answers: GitAnswers, calls: unknown[]): Git {
  return (args): GitResult => {
    calls.push(["git", ...args]);
    const answer = answers[answerKey(args)] ?? [128, "fatal: bad object\n"];
    if (answer === "<undecodable>")
      return {
        code: 0,
        stdoutBytes: Uint8Array.of(0xff),
        stdout: "\ufffd",
        stderr: "",
        text: "\ufffd",
      };
    const [code, raw] = answer;
    if (raw instanceof Uint8Array) {
      const text = decoder.decode(raw);
      return { code, stdoutBytes: raw, stdout: text, stderr: "", text };
    }
    return { code, stdoutBytes: encoder.encode(raw), stdout: raw, stderr: "", text: raw };
  };
}

export function toYaml(value: unknown): YamlValue {
  if (Array.isArray(value)) return value.map(toYaml);
  if (typeof value === "object" && value !== null)
    return new Map(Object.entries(value).map(([key, entry]) => [key, toYaml(entry)]));
  return value as YamlValue;
}
