// Answer a direct --full query with a single usable model. Other rankings, item calls
// and stateful hosts defer silently. Neither route may lock or update the ledger/cache.
import { compare, type Case } from "./select-sandbox.process.test.ts";

const model = "gpt-6.2-sol";
const shapes = [
  "groups: 5",
  "groups: [5]",
  "groups: {a: 1}",
  "groups: [{name: g, models: 5}]",
  "groups: [{name: g, models: [5]}]",
  "policy: []",
  "policy: {a: 1}",
  "policy: null",
];

function query(field: string, role: string): Case {
  const groups = field.startsWith("policy:") ? `    groups: [{name: g, models: [${model}]}]\n` : "";
  return {
    name: role + " with " + field,
    assets: `providers:\n  - id: example\n    ${field}\n${groups}  - id: healthy\n`,
    args: [
      "--full",
      "--available",
      `example:${model},healthy:${model}`,
      "--role",
      role,
      "--complexity",
      "standard",
      "--risk",
      "low",
      ...(role === "reviewer" ? ["--implementer", "claude-opus-5-5"] : []),
    ],
    python: "  note: healthy:" + model + ": pace unavailable",
  };
}

const sample = query("groups: 5", "implementer");
await compare(
  shapes.flatMap((field) => ["implementer", "reviewer"].map((role) => query(field, role))),
  [
    {
      ...sample,
      name: "two eligible offers",
      assets: "providers: [{id: example}, {id: healthy}]\n",
    },
    {
      ...sample,
      name: "tracked",
      args: [...sample.args, "--ref", "item"],
      reason: "flag needs argparse",
      python: "tier T2",
    },
    { ...sample, name: "history", home: { "ledger.jsonl": '{"event":"select","ref":"task"}\n' } },
  ],
);

// Implementer notes follow discovery order. Reviewers list skipped offers first.
// An unconfigured provider has no quota data to diagnose in either role.
function ordered(role: string, ids: string[], providers: string): Case {
  const spec = query("groups: 5", role);
  spec.args[2] = ids.map((id) => id + ":gpt-6-1-terra").join(",");
  return {
    ...spec,
    name: role + " " + ids.join(",") + " against " + providers,
    assets: "providers: " + providers + "\n",
    python: "action: dispatch",
  };
}

const mixed = "[{id: h}, {id: b, groups: 5}, {id: c, policy: []}]";
await compare(
  ["implementer", "reviewer"].flatMap((role) => [
    ordered(role, ["h", "b"], mixed),
    ordered(role, ["b", "h", "c"], mixed),
    ordered(role, ["c", "b", "h"], mixed),
    ordered(role, ["zz"], "[]"),
    ordered(role, ["zz"], "[{id: h}]"),
    ordered(role, ["b", "zz", "c"], mixed),
  ]),
  [],
);
