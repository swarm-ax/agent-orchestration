// The live review signal rows of cases.md (L2.1-L2.8) with their exact Python texts.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { Defer, expandUser } from "../review/report-text.ts";
import {
  landCheckCommand,
  LandingError,
  liveSignal,
  readReviewAttestation,
  sameForgeRange,
} from "./entry.ts";
import type { ForgeRange, JsonObject, LandArgs, LandingAdapter, SignalInput } from "./entry.ts";

const SHA = "a".repeat(40);
const base: LandArgs = { ref: "PR-1", risk: "low", repo: "/work", _repo_spelling: "." };

const STATE: ForgeRange = {
  repo: "github.com/o/r",
  target: "github.com/o/r#12",
  base: "c".repeat(40),
  base_ref: "main",
  head: SHA,
};
const nest = (key: string, value: YamlValue): YamlMap => new Map([[key, value]]);
const assets = (signal?: YamlValue): YamlMap =>
  signal === undefined ? new Map() : nest("preferences", nest("review", nest("signal", signal)));

function signalInput(
  overrides: Partial<SignalInput>,
  read: ForgeRange | string = STATE,
  calls: unknown[] = [],
): SignalInput {
  const adapter: LandingAdapter = {
    read: (target, attestation) => {
      calls.push([target, attestation ?? null]);
      if (typeof read === "string") throw new LandingError(read);
      return read;
    },
    queue: () => assert.fail("queue"),
    queueRecovery: () => assert.fail("queueRecovery"),
  };
  return {
    a: { ...base, attestation: "att.json" },
    replay: { ...base, attestation: "att.json" },
    assets: assets(),
    policy: {},
    prepared: { item: { repo: "github.com/o/r", itemId: "12" }, state: STATE },
    adapter,
    readJson: () => ({
      signal: "status:review/cross-family/12",
      head: SHA,
      target: "github.com/o/r#12",
    }),
    ...overrides,
  };
}

const outcome = (input: SignalInput) => {
  const result = liveSignal(input);
  return "rc" in result
    ? [result.recorded, result.action]
    : [result.signal, result.adapterAttestation];
};

void test("L2.1-L2.8 verify the live review signal", () => {
  const refresh =
    "hold landing; refresh the live review status and attestation through the trusted process and run " +
    landCheckCommand(base, ["--attestation", "att.json"], ["attestation"]);
  const template = { "Review-signal": "status:review/cross-family/<PR>" };
  const label = { "Review-signal": "label:approved" };
  const withAdapter = {
    a: { ...base, attestation: "att.json", adapter: "./adapter", target: "github.com/o/r#12" },
  };
  assert.deepEqual(outcome(signalInput({ assets: assets(null) })), [
    "signal-policy",
    "hold landing; repair preferences.review.signal in assets.yaml",
  ]);
  assert.deepEqual(outcome(signalInput({ assets: assets("label: x") })), [
    "signal-policy",
    "hold landing; repair preferences.review.signal in assets.yaml",
  ]);
  assert.deepEqual(outcome(signalInput({ policy: template, prepared: null })), [
    "signal-target",
    "hold landing; pass --target HOST/REPO#NUMBER with a trusted --adapter or --forge-state and --write-receipt FILE",
  ]);
  assert.deepEqual(outcome(signalInput({ policy: label, a: { ...base, adapter: "github" } })), [
    "adapter-signal",
    "hold landing; use a trusted executable adapter or --forge-state process to verify the live review signal",
  ]);
  assert.deepEqual(outcome(signalInput({ policy: template })), [
    "status:review/cross-family/12",
    null,
  ]);
  assert.deepEqual(outcome(signalInput({ policy: template, readJson: () => ({}) })), [
    "signal-status",
    refresh,
  ]);
  assert.deepEqual(outcome(signalInput({ policy: label, ...withAdapter })), [
    "adapter-attestation",
    "hold landing; supply a current review attestation for the configured signal to the trusted executable adapter",
  ]);
  assert.deepEqual(outcome(signalInput({ policy: template, ...withAdapter }, "gone")), [
    "signal-status",
    refresh,
  ]);
  const labelled = { readJson: () => ({ signal: "label:approved" }) };
  assert.deepEqual(outcome(signalInput({ policy: label, ...withAdapter, ...labelled }, "gone")), [
    "forge-attestation",
    "hold landing; gone",
  ]);
  assert.deepEqual(
    outcome(signalInput({ policy: label, ...withAdapter, ...labelled }, { ...STATE, draft: true })),
    [
      "forge-attestation",
      "hold landing; forge range changed while verifying the live review attestation; rerun land-check",
    ],
  );
  assert.deepEqual(outcome(signalInput({ policy: label, ...withAdapter, ...labelled })), [
    "label:approved",
    { signal: "label:approved" },
  ]);
  assert.deepEqual(outcome(signalInput({})), ["none", null]);
});

void test("L2.6 reads the attested range for --target with the whole attestation, once", () => {
  const label = { "Review-signal": "label:approved" };
  const a = { ...base, attestation: "att.json", adapter: "./adapter", target: "github.com/o/r#12" };
  const attestation = { signal: "label:approved", head: SHA };
  const calls: unknown[] = [];
  const input = signalInput({ policy: label, a, readJson: () => attestation }, STATE, calls);
  assert.deepEqual(outcome(input), ["label:approved", attestation]);
  assert.deepEqual(calls, [["github.com/o/r#12", attestation]]);
  const refused: unknown[] = [];
  const unsigned = signalInput({ policy: label, a, readJson: () => ({}) }, STATE, refused);
  assert.equal(outcome(unsigned)[0], "adapter-attestation");
  assert.deepEqual(refused, []);
});

void test("L2.4 an unreadable attestation is empty; a path only Python can expand defers", () => {
  const read = (fail: Error) => () => {
    throw fail;
  };
  const a = { attestation: "att.json" };
  assert.deepEqual(readReviewAttestation(a, read(new Error("no such file"))), {});
  assert.deepEqual(readReviewAttestation(a, read(new SyntaxError("not JSON"))), {});
  assert.deepEqual(
    readReviewAttestation(a, () => [1]),
    {},
  );
  assert.throws(() => readReviewAttestation(a, read(new TypeError("bug"))), TypeError);
  const home = (path: string) => expandUser(path, "/tmp");
  assert.throws(() => readReviewAttestation({ attestation: "~root/a" }, home), Defer);
  assert.deepEqual(
    readReviewAttestation({ attestation: "~/a" }, (path) => ({ path: home(path) })),
    {
      path: "/tmp/a",
    },
  );
});

void test("_same_forge_range compares like Python: True == 1, False == 0, dicts in any order", () => {
  const with_ = (fields: JsonObject) => ({ ...STATE, ...fields }) as ForgeRange;
  assert.ok(sameForgeRange(with_({ draft: 1 }), with_({ draft: true })));
  assert.ok(sameForgeRange(with_({ draft: 0 }), with_({ draft: false })));
  assert.ok(
    sameForgeRange(with_({ draft: { a: 1, b: [true] } }), with_({ draft: { b: [1], a: 1 } })),
  );
  assert.ok(sameForgeRange(with_({ draft: null }), STATE));
  assert.ok(!sameForgeRange(with_({ draft: 0 }), STATE));
  assert.ok(!sameForgeRange(with_({ draft: false }), with_({ draft: "false" })));
  assert.ok(!sameForgeRange(with_({ draft: { a: 1 } }), with_({ draft: { a: 1, b: 2 } })));
  assert.ok(!sameForgeRange(with_({ draft: [1] }), with_({ draft: { 0: 1 } })));
  assert.ok(!sameForgeRange(with_({ draft: [1] }), with_({ draft: { 0: 1, length: 1 } })));
  assert.ok(!sameForgeRange(with_({ draft: { a: null } }), with_({ draft: { b: null } })));
  assert.ok(!sameForgeRange(with_({ draft: { a: 1 } }), with_({ draft: { a: 2 } })));
  assert.ok(!sameForgeRange(with_({ base_ref: "stack/parent" }), STATE));
  const issues = with_({ linked_issues: ["github.com/o/r#1", "github.com/o/r#2"] });
  assert.ok(
    !sameForgeRange(issues, with_({ linked_issues: ["github.com/o/r#2", "github.com/o/r#1"] })),
  );
});
