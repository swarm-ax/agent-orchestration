// #617 B7a P4c: Node patch-id, non-cap history reader, and CapHooks (P5 owns cap decisions).
import { createHash } from "node:crypto";

import { spawnExec } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import type { CapHooks } from "./cap-flow.ts";
import { ledgerRefKey } from "./ledger-fields.ts";
import { historical, roundEvidence } from "./moved.ts";
import * as ad from "./node-round-adapters.ts";
import * as h from "./node-round-helpers.ts";
import * as io from "./node-round-io.ts";
import type { RecordInput } from "./record-review.ts";

const CAP_NUM = pythonRegex(String.raw`^(?:pr-|.*#)([0-9]+)\Z`, "i");
const ZERO = pythonRegex(String.raw`^0+`);
const IDX = pythonRegex(String.raw`^index [0-9a-f]+\.\.[0-9a-f]+(?: [0-7]+)?\n`);
const HUNK = pythonRegex(String.raw`^@@ -[0-9]+(,[0-9]+)? \+[0-9]+(,[0-9]+)? @@`);
const DIFF =
  "diff --no-ext-diff --no-textconv --no-color --no-renames --binary --full-index --src-prefix=a/ --dst-prefix=b/ --unified=3 --submodule=short --ignore-submodules=none".split(
    " ",
  );
const capKey = (r: unknown) => {
  const [k, m] = [ledgerRefKey(r), typeof r === "string" ? CAP_NUM.exec(r.trim()) : null];
  return k !== null && m !== null ? `PR-${(m[1] ?? "").replace(ZERO, "") || "0"}` : k;
};
const hashDiff = (t: string) =>
  createHash("sha256")
    .update(
      t
        .split("\n")
        .filter((l) => !IDX.test(`${l}\n`))
        .map((l) => l.replace(HUNK, "@@ -0$1 +0$2 @@"))
        .join("\n"),
      "utf8",
    )
    .digest("hex");
function nodePatchId(
  dir: string,
  env: h.Env,
  base: unknown,
  head: unknown,
): { readonly patch?: readonly [string, string]; readonly diff?: string } {
  if (typeof base !== "string" || typeof head !== "string") return {};
  const git = ad.reviewGit(spawnExec, { cwd: dir, env, keepEnv: Object.keys(env) });
  const d = git([...DIFF, base, head, "--"]);
  if (d.code !== 0) return {};
  const id = git(["patch-id", "--verbatim"], d.stdoutBytes);
  const first = id.stdout.trim().split(h.SPACES)[0];
  const diff = d.stdoutBytes.length > 0 ? "nonempty" : "empty";
  return id.code !== 0 || !h.isSet(first)
    ? { diff }
    : { patch: [first as string, hashDiff(d.stdout)] as const, diff };
}
function capHistory(path: string, repo: string, ref: unknown, aliases: io.Aliases) {
  const rk = capKey(ref);
  const all = ad.reviewEntries(path, { events: ["review-round", "review-cap"], strict: true });
  const sc = [...all].filter(
    ([, r]) => io.aliasRepo(r.get("repo"), aliases) === repo && capKey(r.get("ref")) === rk,
  );
  if (sc.length === 0) return { rounds: [], decision: {}, final: {}, snapshots: [] };
  if (sc.some(([, r]) => r.get("event") === "review-cap")) h.defer("cap history is in P5");
  const kept = new Set(
    historical(
      sc.map(([p, r]) => [p, Object.fromEntries(r)] as const),
      { evidence: roundEvidence },
    ).map(([p]) => p),
  );
  const found = ad.reviewRows(
    sc.filter(([p]) => kept.has(p)),
    {
      repo,
      ref: typeof ref === "string" ? ref : "",
      event: "review-round",
      names: new Set([repo]),
      aliases,
      shadowMatch: (_r, ok) => ok,
    },
  );
  if (found.kind === "invalid") throw new io.forge.PyValueError(found.message);
  if (found.rows.some((r) => Boolean(r.cap_decision) || Boolean(r.cap_v1)))
    h.defer("cap history is in P5");
  return { rounds: found.rows, decision: {}, final: {}, snapshots: [] };
}
export const nodeCapHooks = (
  a: h.Row,
  dir: string,
  repo: string,
  inp: RecordInput,
  env: h.Env,
  retry: (r: h.Row, runs: readonly string[]) => string,
): CapHooks => {
  const p5 = () => h.defer("cap step is handled in P5");
  const patch = {
    retry,
    patchId: (b: unknown, hd: unknown) => nodePatchId(dir, env, b, hd),
    observe: (row: h.Row) => {
      const seen = inp.target?.version;
      const target = seen !== undefined && seen.head === row.head ? { target: seen.target } : {};
      return { source: "checkout", supplied: a.base ?? null, ...target };
    },
    compare: () => h.defer("patch version comparison is not ported"),
  };
  const roundPolicy = () => {
    // `_round_policy_dict`: a target policy that says anything wins over the checkout's.
    const policy = inp.target?.policy;
    if (policy !== undefined && Object.keys(policy).length > 0) return policy;
    try {
      return ad.projectOptions(dir, false);
    } catch {
      return {};
    }
  };
  return {
    retry,
    patch,
    roundPolicy,
    capCommand: p5,
    capAction: p5,
    replayCycle: p5,
    validateCycle: p5,
    acceptVerdict: p5,
    checkCapRebase: p5,
    selectedReview: p5,
    updatedRangeAction: p5,
    capRuns: p5,
    hygieneDelta: () => h.defer("hygiene_paths is not ported"),
    history: () => capHistory(inp.path, repo, inp.record.ref, inp.aliases),
    correctionPolicy: (o) => o,
    unresolvedSlot: () => false,
    prCoordinates: () => h.defer("correction coordinates are not ported"),
  };
};
