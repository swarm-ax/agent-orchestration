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
const item = (name: string, args: string[], extra: Partial<Case> = {}): Case => ({
  name: `host ${name}`,
  args: ["p.md", "a", ...args, ...NOW],
  files: one,
  ...extra,
});
const assets = (body: string): Partial<Case> => ({ home: { "assets.yaml": body } });
const nonAscii = (body: string): Partial<Case> => ({
  ...assets(body),
  reason: "beyond plain ASCII",
});
const defers = (name: string, args: string[], extra: Partial<Case>): Case =>
  item(name, args, { defers: true, ...extra });

const cases: Case[] = [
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
  defers("a harness thread env", ["--note", "x"], {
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
  defers("a state change on a numbered ref scans the plans", ["--state", "done"], {
    ...assets(HOST),
    files: { "p.md": plan([numbered]) },
  }),
  defers("a state change on a textual ref scans the plans", ["--state", "done"], {
    ...assets(HOST),
    files: { "p.md": plan([named]) },
  }),
  defers("completing an item reads the ledger", ["--state", "hecho"], {
    home: { "assets.yaml": HOST, "ledger.jsonl": "" },
  }),
  defers("completing an item reads a rotated ledger archive", ["--state", "hecho"], {
    home: { "assets.yaml": HOST, "ledger.jsonl.archive-0000000000000001": "" },
  }),
  defers("a non-ASCII comment in the assets", ["--note", "x"], nonAscii(`# caf\u00e9\n${HOST}`)),
  defers(
    "a thread ID cap in Arabic digits",
    ["--note", "x"],
    nonAscii("preferences:\n  board:\n    thread_id_max_chars: \u0665\u0660\n"),
  ),
  defers("a thread ID cap given as text", ["--note", "x"], {
    ...assets('preferences:\n  board:\n    thread_id_max_chars: "50"\n'),
    reason: "thread_id_max_chars",
  }),
  defers("a word beyond Latin letters", ["--note", "x"], nonAscii(prefixes("pending: [прием]"))),
  defers(
    "digits beyond ASCII parse as numbers in Python",
    ["--note", "x"],
    nonAscii(prefixes("pending: [١٢٣]")),
  ),
  defers("a new row in a word beyond ASCII", ["--new"], {
    ...nonAscii(prefixes("pending: [prêt, pending]")),
    args: ["p.md", "Brand new", "--new", ...NOW],
  }),
];

await runCases(cases);
