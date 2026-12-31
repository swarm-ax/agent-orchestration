import { type Row, RIVAL } from "./direct-final-harness.process.test.ts";

// The rows of incomplete observation fields on an explicit final turn without a receipt (B11a,
// #3495): each field of the observation missing, null, empty, wrongly typed or "unknown", alone
// and combined. The `direct-final-fields*.process.test.ts` files run them in parallel shares.

const full = {
  provider: "claude",
  model: "claude-opus-5-5",
  effort: "high",
  service_tier: "default",
  childRunId: "run-1",
  childThreadId: "worker",
};
const without = (...keys: string[]) =>
  Object.fromEntries(Object.entries(full).filter(([key]) => !keys.includes(key)));
const withFields = (fields: Record<string, unknown>) => ({ ...full, ...fields });
const settings = ["provider", "model", "effort", "service_tier"];

const variants: [string, unknown][] = [
  ["null", null],
  ["empty", ""],
  ["blank", "  "],
  ["unknown", "unknown"],
  ["a number", 42],
  ["a boolean", true],
  ["a list", ["claude"]],
  ["an object", { id: "claude" }],
];

// Python refuses a turn that is no run ID; the engine leaves that refusal to it.
const invalidTurn = (label: string, value: unknown): Row["expect"] =>
  label === "null" || (typeof value === "string" && value !== "" && value.trim() !== "")
    ? "answered"
    : "deferred";

/** Each of `keys` missing, then each variant in its place. */
export const singleRows = (keys: readonly (keyof typeof full)[]): Row[] =>
  keys.flatMap((key) => [
    { name: `${key} missing`, observation: without(key), expect: "answered" },
    ...variants.map(([label, value]): Row => ({
      name: `${key} ${label}`,
      observation: withFields({ [key]: value }),
      expect: key === "childRunId" ? invalidTurn(label, value) : "answered",
    })),
  ]);

const nulls = (keys: readonly string[]) => Object.fromEntries(keys.map((key) => [key, null]));
export const combinedRows: Row[] = [
  { name: "all settings missing", observation: without(...settings), expect: "answered" },
  { name: "all settings null", observation: withFields(nulls(settings)), expect: "answered" },
  {
    name: "all settings empty",
    observation: withFields(Object.fromEntries(settings.map((key) => [key, ""]))),
    expect: "answered",
  },
  {
    name: "provider and model missing",
    observation: without("provider", "model"),
    expect: "answered",
  },
  {
    name: "effort and service tier wrongly typed",
    observation: withFields({ effort: 3, service_tier: false }),
    expect: "answered",
  },
  {
    name: "turn and worker missing",
    observation: without("childRunId", "childThreadId"),
    expect: "answered",
  },
  {
    name: "every field null",
    observation: withFields(nulls(Object.keys(full))),
    expect: "answered",
  },
  { name: "empty object", observation: {}, expect: "answered" },
  { name: "structured content empty", observation: { structuredContent: {} }, expect: "answered" },
  {
    name: "structured content partial",
    observation: { structuredContent: without("effort", "service_tier") },
    expect: "answered",
  },
  {
    name: "structured content not an object",
    observation: { structuredContent: "x", ...without("model") },
    expect: "answered",
  },
  {
    name: "model selection with options and no top-level provider",
    observation: {
      modelSelection: {
        instanceId: "claude",
        model: "claude-opus-5-5",
        options: [{ id: "effort", value: "high" }],
      },
      childRunId: "run-1",
    },
    expect: "answered",
  },
  {
    name: "model selection with malformed options",
    observation: {
      modelSelection: { instanceId: "claude", model: "claude-opus-5-5", options: "high" },
      childRunId: "run-1",
    },
    expect: "answered",
  },
  {
    name: "executed model without model",
    observation: { ...without("model"), executedModel: "claude-opus-5-5" },
    expect: "answered",
  },
  {
    name: "executed model null without model",
    observation: { ...without("model"), executedModel: null },
    expect: "answered",
  },
  {
    name: "executed model wrongly typed",
    observation: { ...full, executed_model: 5 },
    expect: "answered",
  },
  {
    name: "run ID under runId",
    observation: { ...without("childRunId"), runId: "run-1" },
    expect: "answered",
  },
  {
    name: "launch thread without a child thread",
    observation: { ...without("childThreadId"), threadId: "thread-1", projectId: "p" },
    expect: "answered",
  },
  {
    name: "task ID wrongly typed",
    observation: { ...without("effort"), taskId: { id: 1 } },
    expect: "answered",
  },
  {
    name: "partial settings and another turn",
    observation: { ...without("effort"), childRunId: RIVAL },
    expect: "answered",
  },
];
