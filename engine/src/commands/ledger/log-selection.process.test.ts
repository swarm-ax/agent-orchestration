// `log` for a select that carries a rubric, an implementer `--run-id` and an outcome that names a
// failure: the same exit code, stdout, stderr and ledger bytes as the real orch.py. A `d` case defers.
import { close, ledger, NO_CORE, NOW, pick, row } from "./builders.process.test.ts";
import { args, c, checkout, d, fin, runCases, rx, sel, type Case } from "./harness.process.test.ts";

const RUBRIC = {
  size: 1,
  uncertainty: 0,
  deps: 2,
  consequences: 1,
  verification: 0,
  coordination: 2,
};
const at = ["--ref", "item-1"];
const run = (id: string): string[] => ["--run-id", id];
const outcome = (name: string, ...extra: string[]): string[] => fin({ outcome: name }, ...extra);
/** A stored select whose row is given as raw text, so a spelling JSON.stringify would not write survives. */
const raw = (from: string, to: string): Partial<Case> =>
  ledger(row({ rubric: RUBRIC }).replace(from, to));

const cases: Case[] = [
  c("complete copies the rubric after the role", [close()], {
    ...ledger(row({ rubric: RUBRIC })),
    has: rx`"role":"reviewer","rubric":\{"size":1,"uncertainty":0,"deps":2,"consequences":1,"verification":0,"coordination":2\},"service_tier"`,
  }),
  c(
    "complete copies the rubric before the checkout head",
    [fin({ ...NO_CORE, role: null }, ...at)],
    {
      ...ledger(row({ role: "implementer", rubric: RUBRIC })),
      setup: checkout,
      has: rx`"rubric":\{[^}]*\},"checkout_head"`,
    },
  ),
  c("complete copies an empty rubric", [close()], ledger(row({ rubric: {} }))),
  c("complete copies a partial rubric", [close()], ledger(row({ rubric: { size: 2 } }))),
  c("complete copies a rubric of text", [close()], ledger(row({ rubric: { size: "big" } }))),
  c("complete skips a rubric that is a list", [close()], ledger(row({ rubric: [1] }))),
  c("complete skips a rubric that is text", [close()], ledger(row({ rubric: "size=1" }))),
  c("complete skips a null rubric", [close()], ledger(row({ rubric: null }))),
  d("a rubric score spelled as a float", [close()], raw('"size":1', '"size":1.0')),
  d("a rubric with a non-ASCII key", [close()], raw('"size":1', '"t\\u00e9":1')),
  // Python escapes these on write (`\\u00e9`), JSON.stringify does not.
  d("a rubric value stored unescaped", [close()], raw('"size":1', '"size":"\u00c3\u00a9"')),
  d("a rubric value stored with a raw DEL", [close()], raw('"size":1', '"size":"\x7f"')),
  d("a rubric written with spaces", [close()], raw('"size":1,', '"size": 1,')),

  c("implementer select stores the run id", [args({}, ...at, ...run("abc:1/2"))], {
    has: rx`"role":"implementer","run_id":"abc:1/2","service_tier"`,
  }),
  c("implementer select stores auto literally", [args({}, ...at, ...run("auto"))]),
  c("implementer select with a percent-encoded id", [args({}, ...run("a%3Ab"))]),
  c("implementer select in a checkout puts the run id last", [args({}, ...at, ...run("r1"))], {
    setup: checkout,
    has: rx`"checkout_head":"[0-9a-f]{40}","run_id":"r1","service_tier"`,
  }),
  c("implementer select then complete", [
    args({}, ...at, ...run("r1")),
    fin({ ...NO_CORE, role: null }, ...at),
  ]),
  c("select with an invalid run id", [args({}, ...run("a b"))]),
  d("select with an empty run id", [args({}, ...run(""))]),
  c("select by a reviewer with a run id", [sel({}, ...run("r1"))]),
  c("complete with a run id", [fin({ role: null }, ...at, ...run("r1"))]),
  c("friction with a run id derives the repository", [
    ["log", "--event", "friction", "--ref", "item-1", "--note", "n", "--now", NOW, ...run("r1")],
  ]),

  ...["quota", "failed", "stall"].flatMap((name) => [
    c(`${name} without a failure class`, [pick(), close({ outcome: name })]),
    c(`${name} without a class, unreferenced`, [outcome(name)]),
    c(`${name} without a class or a select`, [fin({ outcome: name, role: null }, ...at)]),
    c(`${name} with a failure class`, [
      pick(),
      close({ outcome: name }, "--failure-class", "infra"),
    ]),
    c(`${name} on an explicit select`, [
      sel({ outcome: name }, ...at, "--findings", "2"),
      close({ outcome: name }),
    ]),
  ]),
  c("quota is inferred after the multiplier and before the identity", [outcome("quota", ...at)], {
    has: rx`"quota_multiplier":1,"failure_class":"quota","ref_identity"`,
  }),
  c("an inferred quota beside #12 and a repeated complete", [
    fin({ outcome: "quota" }, "--ref", "#12"),
    fin({ outcome: "quota" }, "--ref", "#12"),
  ]),
  c("every warning in Python's order", [
    fin({ outcome: "failed" }, ...at),
    fin({ outcome: "failed" }, ...at),
  ]),
];

await runCases(cases);
