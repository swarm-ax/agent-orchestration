// The recurring-signature advisories of the `retro-check` report against the real orch.py.
import {
  answers,
  defers,
  ledger,
  line,
  withAssets,
  type Case,
} from "./report-harness.process.test.ts";

const APP = ["--repo", "app"];
let at = 0;
/** A row of its own: the rows differ in `run_id`, so none repeats another. */
const row = (event: string, more: Record<string, unknown>): string =>
  line({ event, repo: "b", run_id: `r${at++}`, ...more });
const hit = (more: Record<string, unknown> = {}): string =>
  row("friction", { signature: "hold:land-check:stale", ...more });
const selects = (count: number, version: string): string =>
  Array.from({ length: count }, () => row("select", { skill_version: version })).join("");
const at1 = { skill_version: "1.2.0" };
const at2 = { skill_version: "1.10.0" };
const both = selects(3, "1.2.0") + selects(3, "1.10.0");
const EQUAL = "a signature row needs Python equality";
const VERSION = "a skill version needs Python";

await answers([
  [
    "one hit",
    APP,
    ledger(hit()),
    "friction: 0 new row(s) for app since the first row (no retro logged)\nok: no",
  ],
  [
    "two hits of two repositories",
    APP,
    ledger(hit(), hit({ repo: "c" })),
    "stale: 2 deduplicated hit(s) across 2 repo(s); insufficient\n",
  ],
  [
    "repositories without a name",
    APP,
    ledger(
      hit({ repo: "unknown" }),
      hit({ repo: "" }),
      hit({ repo: "a\nb" }),
      hit({ repo: undefined }),
    ),
    "4 deduplicated hit(s) across 0 repo(s)",
  ],
  [
    "repeated rows count once",
    APP,
    ledger(hit({ run_id: "x" }), hit({ run_id: "x" }), hit({ run_id: "y" })),
    "stale: 2 dedup",
  ],
  [
    "repeated keys count once",
    APP,
    ledger(hit({ idempotency_key: "k" }), hit({ idempotency_key: "k" }), hit()),
    "stale: 2 dedup",
  ],
  [
    "an empty key is no identity",
    APP,
    ledger(hit({ idempotency_key: "" }), hit({ idempotency_key: "" })),
    "stale: 2 dedup",
  ],
  [
    "a select and a friction share a key",
    APP,
    ledger(both, row("select", { idempotency_key: "k" }), hit({ idempotency_key: "k" }), hit()),
    "stale: 2 dedup",
  ],
  [
    "an invalid signature",
    APP,
    ledger(hit({ signature: "Stale" }), hit({ signature: "Stale" })),
    "logged)\nok: no",
  ],
  [
    "a regression",
    APP,
    ledger(both, hit(at1), hit(at2), hit(at2)),
    "; regressed 1.2.0 -> 1.10.0\n",
  ],
  [
    "an improvement",
    APP,
    ledger(both, hit(at1), hit(at1), hit(at2)),
    "; improved 1.2.0 -> 1.10.0\n",
  ],
  ["no change", APP, ledger(both, hit(at1), hit(at2)), "; unchanged 1.2.0 -> 1.10.0\n"],
  [
    "a rate, not a count",
    APP,
    ledger(both, selects(3, "1.10.0"), hit(at1), hit(at2)),
    "; improved 1.2.0",
  ],
  [
    "the nearest older version with samples",
    APP,
    ledger(both, selects(2, "1.9.0"), selects(3, "0.9.9"), hit(at1), hit(at2)),
    "unchanged 1.2.0 -> 1.10.0",
  ],
  [
    "too few samples of the newest version",
    APP,
    ledger(both, selects(2, "2.0.0"), hit(at1), hit(at2)),
    "; insufficient\n",
  ],
  [
    "a newest version without selects",
    APP,
    ledger(both, hit(at1), hit({ skill_version: "3.0.0" })),
    "; insufficient\n",
  ],
  [
    "versions compare as numbers",
    APP,
    ledger(both, hit({ skill_version: "01.2.0" }), hit(at2)),
    "unchanged 1.2.0",
  ],
  [
    "hits are no samples of a version",
    APP,
    ledger(both, selects(2, "2.0.0"), hit({ skill_version: "2.0.0" }), hit(at1)),
    "; insufficient\n",
  ],
  [
    "a signed row of another event",
    APP,
    ledger(...["gate", "retro"].map((event) => row(event, { signature: "a:b:c" }))),
    "logged)\nok: no",
  ],
  [
    "a version of another form",
    APP,
    ledger(
      both,
      hit({ skill_version: "1.2" }),
      hit({ skill_version: "1.2.0-a.long.suffix" }),
      hit({ skill_version: 1 }),
    ),
    "; unchanged 1.2.0",
  ],
  [
    "a long signature",
    APP,
    ledger(
      hit({ signature: `a:b:${"c".repeat(140)}` }),
      hit({ signature: `a:b:${"c".repeat(140)}` }),
    ),
    `${"c".repeat(115)}…: 2`,
  ],
  [
    "the order and the cap",
    APP,
    ledger(
      ...["z:z:z", "y:y:y", "x:x:x", "w:w:w", "v:v:v"].flatMap((signature) => [
        hit({ signature }),
        hit({ signature }),
      ]),
      hit({ signature: "x:x:x" }),
      hit({ signature: "w:w:w", repo: "c" }),
      hit({ signature: "z:z:z", repo: "c", run_id: "q" }),
    ),
    "advisory: 2 more recurring signature(s) not shown\n",
  ],
  ["rows of an aliased host", APP, withAssets("version: 1\n", hit(), hit()), "stale: 2 dedup"],
] satisfies Case[]);

await defers([
  ["a signature row with a number", APP, ledger(hit({ ref: 7 })), EQUAL],
  ["a select with a nested field", APP, ledger(row("select", { ref: ["x"] })), EQUAL],
  ["a long version", APP, ledger(hit({ skill_version: "1.2.34567890123456789" })), VERSION],
  [
    "a version part past an exact number",
    APP,
    ledger(hit({ skill_version: "0.0.9999999999999999" })),
    VERSION,
  ],
  ["digits outside ASCII", APP, ledger(hit({ skill_version: "1.2.\u0663" })), VERSION],
  [
    "a repository outside ASCII",
    APP,
    ledger(hit({ repo: "straße" })),
    "a signature repository needs Python",
  ],
] satisfies Case[]);
