// The live review signal rows of cases.md (L2.1-L2.8) with their exact Python texts.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { landCheckCommand, LandingError, liveSignal } from "./entry.ts";
import type { ForgeRange, LandArgs, LandingAdapter, SignalInput } from "./entry.ts";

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
): SignalInput {
  const adapter: LandingAdapter = {
    read: () => {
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
  const withAdapter = { a: { ...base, attestation: "att.json", adapter: "./adapter" } };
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
