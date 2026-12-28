// Spec files of the `launch --print-brief` parity cases: name, files below the working directory
// and the rest of the case. Every name here is invented.
type Extra = { defers?: boolean; home?: Record<string, string> };

const rubric =
  "rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 0 }";

const fields: Record<string, string> = {
  role: "implementer",
  title: '"prune the plum tree"',
  brief: "brief.txt",
  available: "[codex:gpt-6-2-sol]",
  harness: "t3",
};

/** A sound spec with `changes` applied; `null` drops a key. */
function spec(changes: Record<string, string | null> = {}, body = rubric): Record<string, string> {
  const lines = Object.entries({ ...fields, ...changes }).flatMap(([key, value]) =>
    value === null ? [] : [`${key}: ${value}`],
  );
  return { "task.launch.yaml": [...lines, body].join("\n") + "\n", "brief.txt": "GOAL: prune\n" };
}

const raw = (text: string): Record<string, string> => ({ "task.launch.yaml": text });
const local = [
  "models:",
  "  - id: orchard-model-1",
  "    family: openai",
  "    strengths: {}",
  "    efforts: [low]",
  "",
].join("\n");
const reviewer = { role: "reviewer", implementer: "orchard-model-1" };

export const printBriefSpecs: [string, Record<string, string>, Extra?][] = [
  ["a sound spec", spec()],
  ["no harness anywhere", spec({ harness: null })],
  ["a blank brief path", spec({ brief: '"  "' })],
  ["an absent brief", spec({ brief: "nowhere.txt" })],
  ["an empty brief", { ...spec(), "brief.txt": " \n" }],
  ["a directory spec", { "task.launch.yaml/child": "" }],
  ["an empty spec file", raw("")],
  ["a list spec", raw("- a\n- b\n")],
  ["a scalar spec", raw("just text\n")],
  ["a bare role", raw("role: implementer\n")],
  ["unknown keys", spec({ colour: "green", size: "3" })],
  ["a version", spec({ version: "2" })],
  ["a boolean version", spec({ version: "true" })],
  ["a null version", spec({ version: "null" })],
  ["a role", spec({ role: "gardener" })],
  ["no role", spec({ role: null })],
  ["numeric names", spec({ title: "3", repo: "false", harness: "7" })],
  ["both brief keys", spec({ brief_inputs: "brief.txt" })],
  ["a short rubric", spec({}, "rubric: { size: 1 }")],
  ["a high rubric", spec({}, rubric.replace("size: 1", "size: 3"))],
  ["an auto ladder", spec({ ladder: "auto" })],
  ["a sound ladder", spec({ ladder: '["codex:gpt-6-2-sol@low"]' })],
  ["a word ladder", spec({ ladder: "up" })],
  ["an empty ladder", spec({ ladder: "[]" })],
  ["bad ladder rungs", spec({ ladder: '["codex/gpt-6-2-sol@low", "x", 3]' })],
  ["a numeric implementer", spec({ implementer: "4" })],
  ["a reviewer without implementer", spec({ role: "reviewer" })],
  ["an unknown implementer", spec(reviewer)],
  ["a local implementer", spec(reviewer), { home: { "catalog.local.yaml": local } }],
  ["a numeric available", spec({ available: "3" })],
  ["no offers", spec({ available: "[]" })],
  ["text offers", spec({ available: '"codex:gpt-6-2-sol, nope"' })],
  ["malformed offers", spec({ available: '["a b:c", ":x", "y:"]' })],
  ["a workspace word", spec({ workspace: "root" })],
  ["a workspace strategy", spec({ workspace: "{ stratgy: root }" })],
  ["a worktree without base", spec({ workspace: "{ strategy: worktree, children: many }" })],
  [
    "workspace types",
    spec({ workspace: "{ strategy: existing_worktree, base: 3, branch: false }" }),
  ],
  ["a caps word", spec({ caps: "none" })],
  [
    "bad caps",
    spec({
      caps: "{ max_escalations: 4, max_children_per_pool: -1, budget: { codex: -2 }, x: 1 }",
    }),
  ],
  ["an empty budget", spec({ caps: "{ budget: {} }" })],
  ["a plan on a worker", spec({ plan: "p.md", multi_item: "yes please" })],
  [
    "an orchestrator plan",
    spec({
      role: "orchestrator",
      plan: "p.md",
      multi_item: "true",
      workspace: "{ strategy: root }",
    }),
  ],
  ["many problems", spec(Object.fromEntries("abcdefghijk".split("").map((key) => [key, "1"])))],
  ["brief inputs", spec({ brief: null, brief_inputs: "brief.txt" }), { defers: true }],
  ["a decimal", spec({ version: "1.0" }), { defers: true }],
  ["a mapped role", spec({ role: "{ a: 1 }" }), { defers: true }],
  ["a numeric offer", spec({ available: "[3]" }), { defers: true }],
  ["a spaced model", spec({ available: '["codex:Sol Six"]' }), { defers: true }],
  ["a broken assets file", spec(), { home: { "assets.yaml": "providers: 3\n" } }],
  [
    "a choice error in assets",
    spec(),
    { home: { "assets.yaml": "preferences: { pay_per_use: maybe }\n" } },
  ],
  ["a non-ASCII title", spec({ title: "podar el ciruelo ñ" })],
  ["a binary brief", { ...spec(), "brief.txt": "\u0000" }],
  ["a numeric spec key", raw("3: x\n")],
];
