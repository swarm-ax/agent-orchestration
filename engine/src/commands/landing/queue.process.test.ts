// Differential tests for the merge-queue choice against the Python oracle: `queue_enabled` and
// `_detected_queue` (cases L4.5-L4.12), with `orch_landing.github_queue` replaced by the fake the
// TypeScript adapter port answers with. Python parses each argv with the real CLI parser and returns
// the namespace it decided on, so both sides decide on the same input.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import fc from "fast-check";

import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import type { YamlValue } from "../../core/yaml.ts";
import { LandingError, queueEnabled } from "./entry.ts";
import type {
  ForgeItem,
  ForgeRange,
  JsonObject,
  LandArgs,
  LandingAdapter,
  Prepared,
} from "./entry.ts";

const root = resolve(fileURLToPath(new URL("../../../../", import.meta.url)));
const QUERY = "query($owner: String!) { repository }";
const reference = String.raw`
import argparse, contextlib, io, json, sys, types
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
parser = orch._sibling_module("orch_cli").build_parser(core)
pre = core._landing_preflight
real_sibling = orch._sibling_module
QUERY = "query($owner: String!) { repository }"

@contextlib.contextmanager
def patched(target, **fakes):
    saved = {name: getattr(target, name) for name in fakes}
    for name, fake in fakes.items():
        setattr(target, name, fake)
    try:
        yield
    finally:
        for name, value in saved.items():
            setattr(target, name, value)

def parse(argv, extra):
    try:
        ns = parser.parse_args(argv)
    except (SystemExit, Exception):
        return None
    for name, value in extra.items():
        setattr(ns, name, value)
    return ns

def plain(ns):
    return {k: v for k, v in vars(ns).items() if v is None or isinstance(v, (str, bool, int, list))}

def copy(ns):
    return argparse.Namespace(**vars(ns))

def queue_op(argv, extra, assets, parsed, prepared, detection):
    ns = parse(argv, extra)
    if ns is None:
        return ["argv-error"]
    a, calls, out = copy(ns), [], io.StringIO()
    item = core.ForgeItem(prepared["item"]["repo"], prepared["item"]["itemId"]) if prepared else None
    landing = core.LandingPreflight(item, prepared["state"], {}, None) if prepared else None
    preflight = argparse.Namespace(item=item, prepared=landing, replay=copy(ns))
    def github_queue(item, branch, deadline=None):
        calls.append([item.repo, branch])
        return detection
    fake = types.SimpleNamespace(github_queue=github_queue, GITHUB_QUEUE_QUERY=QUERY)
    sibling = lambda name: fake if name == "orch_landing" else real_sibling(name)
    with patched(orch, _sibling_module=sibling), contextlib.redirect_stdout(out):
        try:
            result = ["enabled", pre.queue_enabled(core, a, preflight, assets, parsed)]
        except ValueError as exc:
            result = ["error", str(exc)]
    return ["ns", plain(ns), [result, vars(a).get("_landing_recovery"), out.getvalue().splitlines(), calls]]

def run(op):
    try:
        return ["ok", queue_op(*op[1:])]
    except Exception as exc:
        return ["crash", type(exc).__name__]

print(json.dumps([run(op) for op in json.load(sys.stdin)]))
`;

function python(ops: readonly unknown[]): unknown[] {
  const result = spawnSync("python3", ["-c", reference], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", AO_NO_DAEMON: "1", PYTHONIOENCODING: "utf-8" },
    input: JSON.stringify(ops),
    maxBuffer: 256 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as unknown[];
}

function toYaml(value: unknown): YamlValue {
  if (Array.isArray(value)) return value.map(toYaml);
  if (typeof value === "object" && value !== null)
    return new Map(Object.entries(value).map(([key, entry]) => [key, toYaml(entry)]));
  return value as YamlValue;
}

/** The fake adapter: the recorded detection calls and the `gh api graphql` retry. */
function adapterFor(detection: boolean | null, calls: unknown[]): LandingAdapter {
  return {
    read: () => {
      throw new Error("unused");
    },
    queue: (item: ForgeItem, branch: string) => {
      calls.push([item.repo, branch]);
      return detection;
    },
    queueRecovery: (item: ForgeItem, branch: string) => {
      const [host = "", owner = "", name = ""] = item.repo.split("/");
      const fields = [`query=${QUERY}`, `owner=${owner}`, `name=${name}`, `branch=${branch}`];
      const argv = [
        "gh",
        "api",
        "--hostname",
        host,
        "graphql",
        ...fields.flatMap((f) => ["-f", f]),
      ];
      return argv.map(shellQuote).join(" ");
    },
  };
}

type Op = readonly [string, ...unknown[]];

function local(op: Op, want: unknown): unknown {
  const answer = (want as unknown[])[1] as unknown[];
  if (answer[0] !== "ns") return ["ok", answer];
  const ns = answer[1] as LandArgs;
  const [assets, parsed, prepared, detection] = op.slice(3) as [
    unknown,
    JsonObject,
    Prepared | null,
    boolean | null,
  ];
  const calls: unknown[] = [];
  const printed: string[] = [];
  let result: unknown;
  let recovery: string | null = null;
  try {
    const enabled = queueEnabled({
      a: ns,
      replay: ns,
      assets: toYaml(assets) as Map<string, YamlValue>,
      policy: parsed,
      prepared,
      adapter: adapterFor(detection, calls),
      emit: (line) => printed.push(line),
    });
    result = ["enabled", enabled];
  } catch (error) {
    if (!(error instanceof LandingError)) return ["crash"];
    result = ["error", error.message];
    recovery = error.recovery ?? null;
  }
  return ["ok", ["ns", ns, [result, recovery, printed, calls]]];
}

const pick = <T>(...values: T[]) => fc.constantFrom(...values);
const flag = (name: string, value: string | undefined) =>
  value === undefined ? [] : [name, value];
const COMMAND = ["land-check", "--ref", "PR-1", "--risk", "low", "--repo", root];
const STATE: ForgeRange = {
  repo: "github.com/o/r",
  target: "github.com/o/r#12",
  base: "c".repeat(40),
  base_ref: "main",
  head: "a".repeat(40),
};

const queueArb = fc
  .record({
    harness: pick(undefined, undefined, "codex"),
    source: pick<readonly string[]>(
      [],
      ["--adapter", "github"],
      ["--adapter", "github"],
      ["--adapter", "./adapter"],
      ["--forge-state", "state.json"],
    ),
    target: pick(undefined, "github.com/o/r#12"),
    receipt: pick<readonly string[]>(
      [],
      [],
      ["--write-receipt", "r.json"],
      ["--receipt", "r.json"],
    ),
    operation: pick(undefined, "queue", "merge"),
    extra: pick<Record<string, unknown>>({}, {}, { write_receipt: "" }, { receipt: true }),
    mode: pick<unknown>(undefined, undefined, "auto", "off", "required", null, "bogus", true),
    declared: pick<unknown>(undefined, undefined, "on", "off", null, "yes"),
    queueFlag: pick(undefined, true, false),
    branch: pick("main", "release/1"),
    detection: pick(true, false, null),
  })
  .map((c): Op => [
    "queue",
    [
      ...flag("--harness", c.harness),
      ...COMMAND,
      ...c.source,
      ...flag("--target", c.target),
      ...c.receipt,
      ...flag("--operation", c.operation),
    ],
    c.extra,
    c.mode === undefined ? {} : { preferences: { landing: { merge_queue: c.mode } } },
    c.declared === undefined ? {} : { "Merge-queue": c.declared },
    // The forge range is prepared exactly when an adapter or forge state reads it.
    c.source.length > 0
      ? {
          item: { repo: STATE.repo, itemId: "12" },
          state: {
            ...STATE,
            base_ref: c.branch,
            ...(c.queueFlag === undefined ? {} : { merge_queue: c.queueFlag }),
          },
        }
      : null,
    c.detection,
  ]);

void test("the merge-queue choice matches the Python oracle on a fresh corpus", () => {
  const ops = fc
    .sample(queueArb, { numRuns: 2000, seed: 617_57 })
    .map((op) => JSON.parse(JSON.stringify(op)) as Op);
  const expected = python(ops);
  for (const [index, op] of ops.entries()) {
    const want = expected[index];
    assert.equal(JSON.stringify(local(op, want)), JSON.stringify(want), JSON.stringify(op));
  }
  const oracle = JSON.stringify(expected);
  assert.ok(!oracle.includes('["crash",'), "the oracle crashed");
  const refused = oracle.split('"argv-error"').length - 1;
  assert.ok(refused < ops.length * 0.2, `${refused} of ${ops.length} argv refused`);
  for (const marker of ['["enabled",true]', '["enabled",false]', "gh api --hostname github.com"])
    assert.ok(oracle.includes(marker), marker);
  // The corpus reaches every refusal of the decision and the detection warning.
  for (const text of [
    "set preferences.landing.merge_queue to auto, off or required",
    "verify the GitHub queue for the target branch and retry orch.py",
    "confirm the queue with --adapter and --target",
    "queue disabled or unavailable; rerun land-check with --operation merge",
    "verify GitHub queue availability before landing",
    "warning: GitHub queue detection unavailable. Retry detection with orch.py",
    "--write-receipt None",
    "--write-receipt True",
  ])
    assert.ok(oracle.includes(text), text);
});
