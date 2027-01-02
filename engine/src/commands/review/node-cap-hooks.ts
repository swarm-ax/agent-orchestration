// #617 B7a P4c/O18-1: Node patch-id, VersionObservation compare, cap history, and CapHooks.
import { createHash } from "node:crypto";

import { GIT_SPAWN_CODE, GIT_TIMEOUT_CODE, spawnUtf8Exec } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import {
  VersionObservation,
  type ObservedTarget,
  type Unavailable,
  type VersionFacts,
  type VersionTarget,
} from "../landing/version-observation.ts";
import { nodeCapHistory } from "./node-cap-step.ts";
import { createCorrectionPorts } from "./node-correction-ports.ts";
import * as ad from "./node-round-adapters.ts";
import * as h from "./node-round-helpers.ts";

export { createCorrectionPorts, nodeCapHistory };
export { reviewCountView } from "./round-adjacency.ts";

const IDX = pythonRegex(String.raw`^index [0-9a-f]+\.\.[0-9a-f]+(?: [0-7]+)?\n`);
const HUNK = pythonRegex(String.raw`^@@ -[0-9]+(,[0-9]+)? \+[0-9]+(,[0-9]+)? @@`);
const DIFF =
  "diff --no-ext-diff --no-textconv --no-color --no-renames --binary --full-index --src-prefix=a/ --dst-prefix=b/ --unified=3 --submodule=short --ignore-submodules=none".split(
    " ",
  );
const GIT_FLAGS = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];
const GIT_ENV = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_ALLOW_PROTOCOL: "",
  GIT_NO_LAZY_FETCH: "1",
  GIT_OPTIONAL_LOCKS: "0",
};

export function inputGit(dir: string, env: h.Env): ad.Git {
  const merged = { ...env, ...GIT_ENV };
  const base = ad.reviewGit(spawnUtf8Exec, { cwd: dir, env: merged, keepEnv: Object.keys(merged) });
  return (args, input) => base([...GIT_FLAGS, ...args], input);
}

const hashDiff = (t: string, encoding: "utf8" | "latin1") =>
  createHash("sha256")
    .update(
      t
        .split("\n")
        .filter((l) => !IDX.test(`${l}\n`))
        .map((l) => l.replace(HUNK, "@@ -0$1 +0$2 @@"))
        .join("\n"),
      encoding,
    )
    .digest("hex");

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const ASCII = new TextEncoder();
const BYTE_PIPE_LIMIT = 2 * 1024 * 1024;
const OCTAL = Array.from({ length: 256 }, (_, byte) => `\\0${byte.toString(8).padStart(3, "0")}`);

// scriptc's spawnSync takes string stdin. Pass octal escapes as data to the shell's printf
// builtin; the same Git invocation sees the original bytes, including NULs. No second diff.
const BYTE_PIPE = String.raw`
while IFS= read -r line; do
  printf '%b' "$line"
done | git "$@"
`;

const spawnPatchBytes: typeof spawnUtf8Exec = (request) => {
  const chunks: string[] = [];
  const block = 4096;
  for (let at = 0; at < request.input.length; at += block) {
    const bytes = request.input.subarray(at, at + block);
    chunks.push(Array.from(bytes, (byte) => OCTAL[byte]).join("") + "\n");
  }
  return spawnUtf8Exec({
    ...request,
    file: "/bin/sh",
    args: ["-c", BYTE_PIPE, "orch-patch-id", ...request.args],
    input: ASCII.encode(chunks.join("")),
  });
};

function validUtf8(bytes: Uint8Array): boolean {
  try {
    UTF8.decode(bytes);
    return true;
  } catch {
    return false;
  }
}

function hasBinaryPatch(text: string): boolean {
  return text.startsWith("GIT binary patch\n") || text.includes("\nGIT binary patch\n");
}
const PROMISOR_RE = String.raw`^(extensions\.partialclone|remote\..*\.(promisor|partialclonefilter))$`;
const isPromisorMissing = (git: ad.Git, stderr: string): boolean =>
  git(["config", "--get-regexp", PROMISOR_RE]).code === 0 ||
  stderr.includes("lazy fetch") ||
  stderr.includes("promisor");
function nodePatchId(
  dir: string,
  env: h.Env,
  base: unknown,
  head: unknown,
): { readonly patch?: readonly [string, string]; readonly diff?: string } {
  if (typeof base !== "string" || typeof head !== "string") return {};
  const merged = { ...env, ...GIT_ENV };
  const options = { cwd: dir, env: merged, keepEnv: Object.keys(merged) };
  const baseGit = ad.reviewGit(spawnUtf8Exec, options);
  const git: ad.Git = (args, input) => baseGit([...GIT_FLAGS, ...args], input);
  const d = git([...DIFF, base, head, "--"]);
  if (d.code !== 0) {
    // Under GIT_NO_LAZY_FETCH=1 a missing promisor blob makes `git diff` fail; defer before
    // recordPatch() emits a divergent version_diff="unreadable" row without patch_id.
    if (isPromisorMissing(git, d.stderr)) throw new h.Defer("patch diff requires lazy fetch");
    return {};
  }
  const bytePipe = !validUtf8(d.stdoutBytes) || d.stdoutBytes.includes(0);
  if (bytePipe && d.stdoutBytes.length > BYTE_PIPE_LIMIT)
    throw new h.Defer("binary or non-UTF-8 diff needs Python");
  const raw = bytePipe || hasBinaryPatch(d.stdout);
  const patchBase = bytePipe ? ad.reviewGit(spawnPatchBytes, options) : baseGit;
  const id = patchBase([...GIT_FLAGS, "patch-id", "--verbatim"], d.stdoutBytes);
  if (bytePipe && (id.code === GIT_TIMEOUT_CODE || id.code === GIT_SPAWN_CODE))
    throw new h.Defer("binary or non-UTF-8 diff needs Python");
  const words = id.stdout.trim().split(h.SPACES);
  const first = words[0];
  const diff = d.stdoutBytes.length > 0 ? "nonempty" : "empty";
  if (id.code !== 0 || !h.isSet(first) || (raw && words.length !== 2)) return { diff };
  const normalized = raw
    ? hashDiff(Buffer.from(d.stdoutBytes).toString("latin1"), "latin1")
    : hashDiff(d.stdout, "utf8");
  return { patch: [first as string, normalized], diff };
}
function observedTargetOf(target: ad.RecordInput["target"]): ObservedTarget | null {
  const seen = target?.version;
  if (seen !== undefined)
    return { branch: seen.target[0], tip: seen.target[1], remote: seen.target[2] };
  const raw = target?.gathered as
    | Readonly<{ branch: string | null; tip: string | null; remote: string | null }>
    | undefined;
  return raw === undefined ? null : { branch: raw.branch, tip: raw.tip, remote: raw.remote };
}
function toUnavailable(u: Unavailable) {
  return { missing: u.missing, endpoints: u.endpoints, recovery: u.recovery };
}

function buildPatchHooks(
  a: h.Row,
  dir: string,
  inp: ad.RecordInput,
  env: h.Env,
  retry: (r: h.Row, runs: readonly string[]) => string,
): ad.CapHooks["patch"] {
  let latest: { obs: VersionObservation; facts: VersionFacts } | undefined;
  let cachedObs: { subject: string; obs: VersionObservation } | undefined;
  const targetOf = observedTargetOf(inp.target);
  const git = inputGit(dir, env);
  return {
    retry,
    patchId: (b: unknown, hd: unknown) => nodePatchId(dir, env, b, hd),
    observe: (row: h.Row, prior: h.Row) => {
      const seen = inp.target?.version;
      const target: VersionTarget | null =
        seen !== undefined && seen.head === row.head
          ? { ref: seen.target[0], tip: seen.target[1], remote: seen.target[2] }
          : null;
      const subject = h.isStr(row.ref) ? row.ref : h.isStr(inp.record.ref) ? inp.record.ref : "";
      const runId = h.isStr(row.run_id)
        ? row.run_id
        : h.isStr(inp.record.run_id)
          ? inp.record.run_id
          : "";
      const obs =
        cachedObs?.subject === subject
          ? cachedObs.obs
          : (cachedObs = {
              subject,
              obs: new VersionObservation(git, dir, subject, targetOf, { env }),
            }).obs;
      obs.loadObjects(row, prior);
      const resolved = typeof row.base === "string" ? row.base : "";
      const facts = obs.read(row, { kind: "manual", identifier: runId }, target, resolved);
      if (facts.tag === "unavailable") {
        latest = undefined;
        return toUnavailable(facts);
      }
      latest = { obs, facts };
      const supplied = h.isStr(inp.coordinates.base)
        ? inp.coordinates.base
        : h.isStr(a.base)
          ? a.base
          : facts.supplied;
      return target !== null
        ? { target: [target.ref, target.tip, target.remote] as const, source: "manual", supplied }
        : { source: "manual", supplied };
    },
    compare: (prior: h.Row) => {
      // recordPatch returns the current read's error before calling compare, as Python does.
      if (latest === undefined)
        throw new Error("patch comparison requires a successful observation");
      const compared = latest.obs.compare(prior, latest.facts, {
        allowRewrite: true,
        allowUnionConflict: true,
      });
      return compared.error === null
        ? { kind: compared.kind }
        : { kind: compared.kind, error: toUnavailable(compared.error) };
    },
  };
}
export const nodeCapHooks = (
  a: h.Row,
  dir: string,
  repo: string,
  inp: ad.RecordInput,
  env: h.Env,
  retry: (r: h.Row, runs: readonly string[]) => string,
  assets: h.RoundAssets = { map: new Map(), text: "" },
  cwd?: string,
  shadowMatch?: (row: h.Row, admitted: boolean, reader: string) => boolean,
  unresolvedSlot: ad.CapHooks["unresolvedSlot"] = () => false,
): ad.CapHooks => {
  const p5 = () => h.defer("cap step is handled in P5");
  const ref = h.isStr(inp.record.ref) ? inp.record.ref : h.isStr(a.ref) ? a.ref : "";
  const correction = createCorrectionPorts({
    a,
    root: dir,
    repo,
    path: inp.path,
    now: inp.now,
    aliases: inp.aliases,
    assets,
    env,
    ...(cwd === undefined ? {} : { cwd }),
    ...(shadowMatch === undefined ? {} : { shadowMatch }),
    ...(inp.target === undefined ? {} : { initialTarget: inp.target }),
  });
  const roundPolicy = () => {
    // `_round_policy_dict`: a target policy that says anything wins over the checkout's.
    const policy = inp.target?.policy;
    if (policy !== undefined && Object.keys(policy).length > 0) return policy;
    try {
      const options = ad.projectOptions(dir, false);
      const highRisk = ad.selectedPolicy(dir)[1].fields.get("High risk");
      return highRisk === undefined ? options : { ...options, "High risk": highRisk };
    } catch {
      return {};
    }
  };
  return {
    retry,
    patch: buildPatchHooks(a, dir, inp, env, retry),
    roundPolicy,
    capCommand: p5,
    capAction: p5,
    replayCycle: (history, options) => {
      try {
        return correction.replayCycle(ref, history, options);
      } catch (error) {
        if (error instanceof ad.PyValueError) return error.message;
        throw error;
      }
    },
    validateCycle: correction.validateCycle,
    acceptVerdict: correction.acceptVerdict,
    checkCapRebase: p5,
    selectedReview: p5,
    updatedRangeAction: p5,
    capRuns: p5,
    hygieneDelta: (base, head) =>
      ad.isHygieneDelta(
        ad.reviewGit(spawnUtf8Exec, { cwd: dir, env, keepEnv: Object.keys(env), timeoutMs: 5_000 }),
        base,
        head,
        roundPolicy(),
      ),
    history: () => nodeCapHistory(inp.path, repo, inp.record.ref, inp.aliases, shadowMatch),
    correctionPolicy: correction.correctionPolicy,
    unresolvedSlot,
    prCoordinates: () => correction.prCoordinates(ref),
  };
};
