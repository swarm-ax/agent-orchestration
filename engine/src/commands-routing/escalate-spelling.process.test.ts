// One item under several spellings in the `escalate` history, each case against Python on the
// same host. Every case only asks, so a counted row shows in the printed totals.
import { ledgerRow, runCases, type Case, type Edit } from "./escalate-harness.process.test.ts";

type Fields = Record<string, unknown>;
type Shape = { name: string; row: Fields };

const REPO = "maintainers/orchard";
const recent = new Date(Date.now() - 3_600_000).toISOString();
const typed = (item: string, kind = "unknown", claim = ""): Fields => ({
  ref_identity: { version: 1, kind: "unverified", item_kind: kind, item_id: item, claim },
});
const label = (id: string, namespace = "orchard", external = false): Fields => ({
  ref_identity: {
    version: 1,
    kind: "local",
    namespace,
    local_id: id,
    ...(external ? { external: "unverified" } : {}),
  },
});
const forge = (item: string, path = REPO, route?: string): Fields => ({
  ref_identity: {
    version: 1,
    authority: "github.com",
    repo_path: path,
    kind: "pr",
    item_id: item,
    proof: { fetch: `github.com/${path}`, ...(route === undefined ? {} : { route }) },
  },
});
const shape = (name: string, ref: string, fields: Fields = {}): Shape => ({
  name,
  row: { ref, ...fields },
});

const spent = (row: Fields): Edit =>
  ledgerRow({
    event: "escalate",
    role: "implementer",
    from: "codex:gpt-6-2-sol@low",
    to: "codex:gpt-6-2-sol@medium",
    cause: "rework",
    ...row,
  });
const handback = (row: Fields): Edit =>
  ledgerRow({
    event: "complete",
    role: "implementer",
    outcome: "incomplete",
    effective: "codex:gpt-6-2-sol@medium",
    run_id: "early-1",
    ts: recent,
    ...row,
  });
const dry = ["--dry-run"];
const ask = (name: string, ref: string, edit: Edit, says: string, flags = {}): Case => ({
  name,
  edit,
  flags: { "--ref": ref, ...flags },
  append: dry,
  says,
});

/** The rows Python cannot tell apart from a typed 41, so each one spends an escalation. */
const sameNumber: Shape[] = [
  shape("#41", "#41", typed("41")),
  shape("a bare #41", "#41"),
  shape("41", "41", typed("41")),
  shape("a bare 41", "41"),
  shape("a bare 041", "041"),
  shape("pr-41", "pr-41", label("pr-41", "orchard", true)),
  shape("PR-41", "PR-41", label("PR-41", "orchard", true)),
  shape("a bare PR-41", "PR-41"),
  shape("an aliased #41", "#41", { repo: "orchard-old", ...typed("41") }),
];

/** Rows that hold the digits of 41 and name something else. */
const otherItems: Shape[] = [
  shape("#8", "#8", typed("8")),
  shape("#410", "#410", typed("410")),
  shape("qa-41", "qa-41", label("qa-41")),
  shape("pr-41-fix", "pr-41-fix", label("pr-41-fix")),
  shape("issue-41", "issue-41", label("issue-41")),
];

const PULL = `github.com-maintainers-orchard#41`;
const proven: Shape[] = [
  shape("the proven pull request", PULL, forge("41")),
  shape(
    "the pull request by its URL",
    "https:-github.com-maintainers-orchard-pull-41",
    forge("41", REPO, "pull"),
  ),
];

const numbers = ["41", "#41", "pr-41"].flatMap((ref): Case[] => [
  ...sameNumber.map(({ name, row }) =>
    ask(`${ref} spends the escalation of ${name}`, ref, spent(row), "escalation 2 of 2"),
  ),
  ...otherItems.map(({ name, row }) =>
    ask(`${ref} leaves the escalation of ${name} alone`, ref, spent(row), "escalation 1 of 2"),
  ),
]);

const labels: Case[] = [
  ask("a label typed with a slash", "fix-x", spent({ ref: "fix-x", ...label("fix/x") }), "2 of 2"),
  ask("a label typed with a space", "fix-x", spent({ ref: "fix-x", ...label("fix x") }), "2 of 2"),
  ask("a longer label", "fix-x", spent({ ref: "fix-x2", ...label("fix-x2") }), "1 of 2"),
];

const statusFlags = { "--cause": "status" };
const others: Case[] = [
  ...["41", "#41"].map((ref) =>
    ask(
      `${ref} continues after the handback of pr-41`,
      ref,
      handback({ ref: "pr-41", ...label("pr-41", "orchard", true) }),
      "continue (1 of 2)",
      statusFlags,
    ),
  ),
  {
    ...ask("a renamed project needs Python", "41", spent({}), ""),
    edit: spent({ repo: "orchard-old", ref: "pr-41", ...label("pr-41", "orchard-old", true) }),
    reason: "other rows name the pull request",
  },
  ...proven.map(({ name, row }) => ask(`#41 against ${name}`, "#41", spent(row), "2 of 2")),
];

runCases([...numbers, ...labels, ...others]);
