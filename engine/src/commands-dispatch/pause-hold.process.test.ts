import { pythonRegex } from "../parity/regex.ts";
import {
  assets,
  flags,
  lines,
  paused,
  receipt,
  ref,
  runCases,
} from "./verdict-harness.process.test.ts";
import type { Case } from "./verdict-harness.process.test.ts";

// A pause that really holds is answered natively, as `dispatch_check_cmd` does: exit 0, nothing written.
const held = pythonRegex(String.raw`^action: hold .* until the owner resumes it\n\Z`);
const expected = (at: string, ...more: string[]): string[] => [
  "--ref",
  at,
  "--expected",
  "claude:claude-opus-5-5@high",
  ...more,
];
const plan = (records: Record<string, string>, cell = "#1", id = "A"): string =>
  paused("plan", cell)
    ["plans/p.md"]?.replace('{"plan":"wait"}', JSON.stringify(records))
    .replace("| A |", `| ${id} |`) ?? "";
const at = (name: string, text: string): Record<string, string> => ({ [`plans/${name}.md`]: text });
// Old rows beside ones whose turn is percent-encoded: a hold reads neither.
const encoded = lines(
  receipt(),
  { event: "select", run_id: "sel-1", worker_run: "turn:1", exact_run: "turn%3A1" },
  { event: "select", run_id: "sel-1", worker_run: "turn:2" },
);
const overlay = (harness: string, preference: string): Record<string, string> => ({
  "assets.yaml": `${assets}harnesses:\n  ${harness}:\n    preferences:\n      ${preference}\n`,
});
const hold = (name: string, over: Omit<Case, "name">): Case => ({
  name,
  oracleOutput: held,
  oracleExitCode: 0,
  ...over,
});

await runCases([
  hold("the whole plan under its slug", {
    args: expected("p"),
    files: at("p", plan({ plan: "w" })),
  }),
  hold("a receipt check of the slug", {
    args: flags({ "--ref": "p" }),
    files: at("p", plan({ plan: "w" })),
    ledger: encoded,
  }),
  hold("an unknown receipt, which Python reads after the pause", {
    args: flags({ "--ref": "p", "--selection": "absent", "--now": "never" }),
    files: at("p", plan({ plan: "w" })),
    ledger: "not json\n",
  }),
  hold("a final review", {
    args: [...flags({ "--ref": "p" }), "--final-review", "--full"],
    files: at("p", plan({ plan: "w" })),
  }),
  hold("a row of a whole-plan pause", {
    args: flags(),
    files: at("p", plan({ plan: "w" }, "#12")),
    ledger: encoded,
  }),
  hold("a plan: ref of a row", {
    args: expected("plan:x"),
    files: at("p", plan({ "item A": "w" }, "plan:x")),
  }),
  hold("a plan: ref record", {
    args: expected("plan:x"),
    files: at("p", plan({ "ref plan:x": "w" })),
  }),
  hold("an item by its ID", { args: expected("A"), files: at("p", plan({ "item A": "w" })) }),
  hold("a row by pull request", {
    files: at("p", plan({ "item A": "w" }, "#12")),
    ledger: encoded,
  }),
  hold("a linked row's ref record", { files: at("p", plan({ "ref o/r#14": "w" }, "#12, #14")) }),
  hold("a bare number record", { files: at("p", plan({ "ref #12": "w" })) }),
  hold("a bare number query", {
    args: expected("#12"),
    files: at("p", plan({ "ref o/r#12": "w" })),
  }),
  hold("an issue URL", {
    args: expected("https://github.com/o/r/issues/12"),
    files: at("p", plan({ "ref o/r#12": "w" })),
  }),
  hold("a URL ref with a fragment", {
    args: expected("https://github.com/o/r/pull/12#discussion_r1"),
    files: at("p", plan({ "ref o/r#12": "w" })),
    oracleStderr: "advisory: removed URL credentials or forge query/fragment from --ref\n",
  }),
  hold("a record with URL credentials", {
    args: expected("o/r#12"),
    files: at("p", plan({ "ref https://u:s@github.com/o/r/pull/12": "w" })),
  }),
  hold("the first of two holding plans", {
    files: { ...at("b", plan({ "item A": "w" }, "#12")), ...at("a-z", plan({ plan: "w" }, "#12")) },
  }),
  hold("the holder after a clear plan", {
    files: {
      ...at("a", plan({ "item A": "w" }, "#13")),
      ...at("b", plan({ "item A": "w" }, "#12")),
    },
  }),
  hold("an unpaused plan beside it", {
    files: { ...at("p", plan({ "item A": "w" }, "#12")), ...at("q", "# Q\n") },
  }),
  // The harness overlay and the repository policy both precede the pause.
  hold("a plan beside this harness's overlay", {
    args: expected("p"),
    files: { ...at("p", plan({ plan: "w" })), ...overlay("t3", "low_threshold: 1") },
  }),
  hold("a plan under the harness the flag names, past another's unmodelled overlay", {
    args: expected("p", "--harness", "codex"),
    files: { ...at("p", plan({ plan: "w" })), ...overlay("t3", "plans: {}") },
  }),
  {
    name: "a plan under an unmodelled overlay of the harness the flag names",
    args: expected("p", "--harness", "codex"),
    files: { ...at("p", plan({ plan: "w" })), ...overlay("codex", "plans: {}") },
    defers: true,
  },
  {
    name: "a malformed Skill-version holds before the pause",
    args: expected("p"),
    files: at("p", plan({ plan: "w" })),
    policy: "Skill-version: 999.0.0",
    oracleExitCode: 3,
  },
  // What is not modelled stays with Python.
  {
    name: "another plan with a broken record",
    files: { ...at("p", plan({ "item A": "w" }, "#12")), ...at("q", plan({ bad: "w" })) },
    defers: true,
  },
  {
    name: "a plan that is a folder",
    files: { ...at("p", plan({ "item A": "w" }, "#12")), "plans/q.md/keep": "" },
    defers: true,
  },
  {
    name: "a hold only a child thread gives",
    args: expected("o/r#40"),
    files: {
      ...at("p", plan({ "item A": "w" })),
      "plans/p.threads.json": JSON.stringify({
        repo: "o/r",
        threads: [{ id: "c", ref: "A", state: "running", role: "implementer" }],
      }),
    },
    defers: true,
  },
  {
    name: "another repository's checkout",
    args: expected("p", "--repo-dir", "."),
    files: at("p", plan({ plan: "w" })),
    defers: true,
  },
  {
    name: "a bare number under a repository name",
    args: expected("#12", "--repo-name", "r"),
    files: at("p", plan({ "ref o/r#12": "w" })),
    defers: true,
  },
  {
    name: "a policy Python warns about",
    args: expected("p"),
    files: at("p", plan({ plan: "w" })),
    policy: "Nope: x",
    defers: true,
  },
  {
    name: "a table without IDs",
    args: expected(ref),
    files: at("p", plan({ "item A": "w" }, "#12").replace("| ID |", "| Code |")),
    defers: true,
  },
]);
