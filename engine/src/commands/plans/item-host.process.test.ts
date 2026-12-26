import { checkCli, d } from "../ledger/harness.process.test.ts";
import { type Case, NOW, plan, runCases } from "./item-harness.process.test.ts";

// Differential parity for `item` on a host with an assets file (see item-harness.process.test.ts).
const prefixes = (...lines: string[]): string =>
  ["preferences:", "  board:", "    state_prefixes:", ...lines.map((l) => `      ${l}`), ""].join(
    "\n",
  );
const HOST = prefixes(
  "pending: [pendiente, pending]",
  "in-progress: [en curso, in progress]",
  "needs-owner: [te necesita, needs owner]",
  "done: [hecho, done]",
  "blocked: [bloqueado, blocked]",
);
const free = "| a | First | pendiente |  | no |  |  |  |  |";
const numbered = "| a | First | pending | #1 | no |  |  |  |  |";
const named = "| a | First | pending | Shared | no |  |  |  |  |";
const one = { "p.md": plan([free]) };
// A plan that names its repo, and another plan of the same repo with another owner.
const ROUTED = ["Owner thread: t-1", "Repo: o/r"];
const OTHER = ["Owner thread: t-2", "Repo: o/r"];
const threadId = "t".repeat(200);
// One more cell on every table line.
const harnessPlan = plan([free])
  .replace("| Updated |", "| Updated | Thread harnesses |")
  .replace("|---|\n", "|---|---|\n")
  .replace(free, `${free}  |`);
const item = (name: string, args: string[], extra: Partial<Case> = {}): Case => ({
  name: `host ${name}`,
  args: ["p.md", "a", ...args, ...NOW],
  files: one,
  ...extra,
});
const assets = (body: string): Partial<Case> => ({ home: { "assets.yaml": body } });
const unread = (body: string): Partial<Case> => ({
  ...assets(body),
  reason: "Python may read differently",
});
const defers = (name: string, args: string[], extra: Partial<Case>): Case =>
  item(name, args, { defers: true, ...extra });

for (const bits of [0o300, 0o100, 0o000]) {
  await checkCli(
    d(
      `item with assets directory mode ${bits.toString(8)}`,
      [["item", "p", "a", "--state", "done", ...NOW]],
      {
        assetsAt: "config/assets.yaml",
        home: { "config/assets.yaml": "providers: []\n", "config/plans/p.md": plan([free]) },
      },
    ),
    { mode: { dir: "config", bits } },
  );
}
await checkCli(
  d(
    "item edits a plan in a write-and-search-only directory",
    [["item", "p", "a", "--state", "done", ...NOW]],
    {
      home: {
        "assets.yaml": "providers: []\n",
        "plans/p.md": plan(["| a | First | pending |  | no |  |  |  |  |"]),
      },
    },
  ),
  { mode: { dir: "plans", bits: 0o300 }, pythonExit: 0 },
);

const cases: Case[] = [
  item("a thread assignment", ["--thread", "t-2"], assets(HOST)),
  item(
    "a thread assignment on a started row",
    ["--state", "en curso", "--thread", threadId],
    assets(HOST),
  ),
  item("an empty thread clears the assignment", ["--thread", ""], assets(HOST)),
  item("an invalid thread ID is refused", ["--thread", "two words"], assets(HOST)),
  item("a thread ID past the cap is refused", ["--thread", `${threadId}t`], assets(HOST)),
  item("a thread assignment beside a harness column", ["--thread", "t-2"], {
    ...assets(HOST),
    files: { "p.md": harnessPlan },
  }),
  item("assets without prefixes, note update", ["--note", "x"], assets("providers: []\n")),
  item("custom in-progress word", ["--state", "en curso"], assets(HOST)),
  item("custom done word", ["--state", "hecho"], assets(HOST)),
  item("a default word the config replaced is refused", ["--state", "running"], assets(HOST)),
  item("a new row starts in the first pending word", ["--new"], {
    ...assets(HOST),
    args: ["p.md", "Brand new", "--new", ...NOW],
  }),
  item("duplicate prefixes make the config invalid", ["--state", "mine"], {
    ...assets(prefixes("pending: [mine, mine]")),
    files: { "p.md": plan([free.replace("pendiente", "mine")]) },
  }),
  item("words equal after whitespace folding are distinct", ["--state", "zz  one"], {
    ...assets(prefixes("pending: [zz one, zz  one]")),
    files: { "p.md": plan([free.replace("pendiente", "zz one")]) },
  }),
  item("a tab inside a word makes the config invalid", ["--state", "zz one"], {
    ...assets(prefixes("pending: [zz\tone]")),
    files: { "p.md": plan([free.replace("pendiente", "zz one")]) },
  }),
  item("an unknown group makes the config invalid", ["--state", "mine"], {
    ...assets(prefixes("pending: [mine]", "constructor: [x]")),
    files: { "p.md": plan([free.replace("pendiente", "mine")]) },
  }),
  item("words equal only by casefold make the config invalid", ["--state", "mine"], {
    ...assets(prefixes("pending: [mine, DONE]")),
    files: { "p.md": plan([free.replace("pendiente", "mine")]) },
  }),
  item("a word with a trailing space makes the config invalid", ["--state", "mine"], {
    ...assets(prefixes('pending: ["mine "]')),
    files: { "p.md": plan([free.replace("pendiente", "mine")]) },
  }),
  item("policy without Board is read", ["--note", "x"], {
    ...assets(HOST),
    files: { "p.md": plan([free]), "AGENTS.md": "## Orchestration\n- Implement: follow it\n" },
  }),
  item("a ledger beside the assets, a non-done update", ["--note", "x"], {
    home: { "assets.yaml": HOST, "ledger.jsonl": "" },
  }),
  defers("harness overlays", ["--note", "x"], assets("harnesses:\n  h: {}\n")),
  defers(
    "plans.state other than markdown",
    ["--note", "x"],
    assets("preferences:\n  plans:\n    state: sqlite\n"),
  ),
  defers("plans.state null", ["--note", "x"], assets("preferences:\n  plans:\n    state:\n")),
  defers(
    "a thread ID cap",
    ["--note", "x"],
    assets("preferences:\n  board:\n    thread_id_max_chars: 50\n"),
  ),
  defers("duplicate provider IDs", ["--note", "x"], assets("providers:\n  - id: x\n  - id: x\n")),
  defers(
    "provider IDs equal by casefold",
    ["--note", "x"],
    assets("providers:\n  - id: Codex\n  - id: codex\n"),
  ),
  defers("assets that are not a mapping", ["--note", "x"], assets("- a\n")),
  item("a harness thread env, on a plan with an owner", ["--note", "x"], {
    ...assets(HOST),
    env: { CODEX_THREAD_ID: "t" },
  }),
  defers("a policy Board override", ["--note", "x"], {
    ...assets(HOST),
    files: { "p.md": plan([free]), "AGENTS.md": '## Orchestration\n- Board: {"language":"es"}\n' },
  }),
  defers("a policy that is not a plain file", ["--note", "x"], {
    ...assets(HOST),
    link: ["AGENTS.md", "p.md"],
  }),
  item("a state change on a numbered ref with no other plan", ["--state", "done"], {
    ...assets(HOST),
    files: { "p.md": plan([numbered]) },
  }),
  item("a state change on a textual ref, the same ref waiting in this plan", ["--state", "done"], {
    ...assets(HOST),
    files: {
      "p.md": plan([named, "| b | Second | pending | Shared | yes: pick |  |  |  |  |"]),
    },
  }),
  item("a state change beside plans that cannot be routed to", ["--state", "done"], {
    home: {
      "assets.yaml": HOST,
      "plans/other.md": plan(["| z | Other | pending | #2 | yes: pick |  |  |  |  |"], OTHER),
      "plans/notes.md": "# Sin tabla \u2014 se\u00f1al\n",
      "plans/other.log.md": plan(["| z | Log | pending | #1 | yes: pick |  |  |  |  |"], OTHER),
    },
    files: { "p.md": plan([numbered], ROUTED) },
  }),
  item("a plan beside it without an Items table may hold any text", ["--state", "done"], {
    home: { "assets.yaml": HOST, "plans/notes.md": "# Sin tabla \u{1f331}\n#1\n" },
    files: { "p.md": plan([numbered], ROUTED) },
  }),
  item("a plan beside it without a needs-owner column may hold any text", ["--state", "done"], {
    home: { "assets.yaml": HOST, "plans/notes.md": "## Current state\n\n\u017f #1\n" },
    files: { "p.md": plan([numbered], ROUTED) },
  }),
  item("a plan beside it with an Items table and an emoji", ["--state", "done"], {
    home: {
      "assets.yaml": HOST,
      "plans/other.md": `${plan(["| z | Other | pending | #2 | no |  |  |  |  |"], OTHER)}\u{1f331}\n`,
    },
    files: { "p.md": plan([numbered], ROUTED) },
  }),
  defers("a linked plan beside it routes like any other", ["--state", "done"], {
    home: {
      "assets.yaml": HOST,
      "plans/notes.md": "",
      "target.md": plan(["| z | Other | pending | #1 | yes: pick |  |  |  |  |"], OTHER),
    },
    files: { "p.md": plan([numbered], ROUTED) },
    link: ["../home/plans/linked.md", "../target.md"],
    reason: "decision route",
  }),
  item("a dangling link beside it is skipped", ["--state", "done"], {
    home: { "assets.yaml": HOST, "plans/notes.md": "" },
    files: { "p.md": plan([numbered], ROUTED) },
    link: ["../home/plans/gone.md", "../missing.md"],
  }),
  // Only a literal `false` turns the unblock marker off; any other value keeps it.
  ...["false", "False", "true", "no", '"false"', "0"].map((value) =>
    item(`an unblocked row with warn_blocked_without_friction ${value}`, ["--state", "pending"], {
      ...assets(
        `# se\u00f1al\npreferences:\n  plans:\n    warn_blocked_without_friction: ${value}\n`,
      ),
      files: { "p.md": plan([free.replace("pendiente", "blocked")]) },
    }),
  ),
  ...["#1", "o/r#1", "#001", "#1-3", "https://github.com/o/r/pull/1"].map((ref) =>
    defers(`a route to another plan waiting on ${ref}`, ["--state", "done"], {
      home: {
        "assets.yaml": HOST,
        "plans/other.md": plan([`| z | Other | pending | ${ref} | yes: pick |  |  |  |  |`], OTHER),
      },
      files: { "p.md": plan([numbered], ROUTED) },
      reason: "decision route",
    }),
  ),
  defers("a route on a textual ref", ["--no-needs-owner"], {
    home: {
      "assets.yaml": HOST,
      "plans/other.md": plan(["| z | Other | te necesita | Shared | no |  |  |  |  |"], OTHER),
    },
    files: { "p.md": plan([named]) },
    reason: "decision route",
  }),
  item("completing an item reads the ledger", ["--state", "hecho"], {
    home: { "assets.yaml": HOST, "ledger.jsonl": "" },
    files: { "p.md": plan([free], ROUTED) },
  }),
  item("completing an item reads a rotated ledger archive", ["--state", "hecho"], {
    home: { "assets.yaml": HOST, "ledger.jsonl.archive-0000000000000001": "" },
    files: { "p.md": plan([free], ROUTED) },
  }),
  item("a non-ASCII comment in the assets", ["--note", "x"], assets(`# caf\u00e9\n${HOST}`)),
  defers(
    "a thread ID cap in Arabic digits",
    ["--note", "x"],
    unread("preferences:\n  board:\n    thread_id_max_chars: \u0665\u0660\n"),
  ),
  defers("a thread ID cap given as text", ["--note", "x"], {
    ...assets('preferences:\n  board:\n    thread_id_max_chars: "50"\n'),
    reason: "thread_id_max_chars",
  }),
  defers("a word beyond Latin letters", ["--note", "x"], unread(prefixes("pending: [прием]"))),
  defers(
    "digits beyond ASCII parse as numbers in Python",
    ["--note", "x"],
    unread(prefixes("pending: [١٢٣]")),
  ),
  item("a new row in a Latin-1 word", ["--new"], {
    ...assets(prefixes("pending: [prêt, pending]")),
    args: ["p.md", "Brand new", "--new", ...NOW],
  }),
];

await runCases(cases);
