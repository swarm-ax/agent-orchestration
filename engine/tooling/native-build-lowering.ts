// scriptc lowers child-process stdio with a small implementation first. One use that it does not cover
// aborts that pass ("stream-flags") and lowers the whole engine again with general streams, about a
// quarter more lowering time on every native build. scriptc reports it only under SCRIPTC_TIMING=1.
const RECORD = /^scriptc (?:timing|lowering) \{.*\}$/u;
// A build that lowered, or the phases that take a lowered program from the cache or a file.
const LOWERED =
  /^scriptc lowering \{|"phase":"(?:frontend-cache-(?:hit|equivalent)|unchanged-build-hit|lowered-read)"/u;
const RELOWERED = /"aborted"\s*:\s*"stream-flags"|general-streams-relower/u;

export const STREAM_FLAGS_ACTION = [
  "scriptc lowered the engine twice: child-process stdio in src/ needs general streams (stream-flags -> general-streams-relower).",
  "action: find the new use in the code native.ts reaches, and rewrite it:",
  "- stdin.end(data): use stdin.write(data), then stdin.end() (giveStdin in src/stdin-handover.ts)",
  '- stdin.write(data, callback): use the result of write, with once("drain") or setImmediate, and on("error")',
  "- child.stdout as a Readable (a field, parameter or variable): keep the concrete child and read child.stdout where it is used",
  '- child.stdout.on("error"), child.stdout.destroy() or for await over child.stdout: use on("data") and the child\'s "close" and "error" events',
].join("\n");

type Lowering = {
  /** The compiler's own messages, without the timing records. */
  messages: string;
  verdict: "once" | "twice" | "unknown";
};

/** Reads the stderr of a `scriptc build` that ran with SCRIPTC_TIMING=1. */
export function readLowering(stderr: string): Lowering {
  const lines = stderr.split("\n");
  const seen = lines.some((line) => RECORD.test(line) && LOWERED.test(line));
  return {
    messages: lines.filter((line) => !RECORD.test(line)).join("\n"),
    verdict: RELOWERED.test(stderr) ? "twice" : seen ? "once" : "unknown",
  };
}
