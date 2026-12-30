// `--ref owner/repo#N`, an issue URL and `PR-N` receipts, as `orch.py select` writes them: the
// engine against `orch.py` for each answer it gives, and a defer for the rest.
import { cleanRef } from "../projection/clean-ref.ts";
import {
  assets,
  flags,
  lines,
  paused,
  receipt,
  round,
  runCases,
  type Case,
  type Fields,
} from "./verdict-harness.process.test.ts";

type Form = { ref: string; identity: Fields };

const short: Form = {
  ref: "o/r#12",
  identity: {
    version: 1,
    authority: "github.com",
    repo_path: "o/r",
    kind: "pr",
    item_id: "12",
    proof: { fetch: "github.com/o/r" },
  },
};
const issue: Form = {
  ref: "https://github.com/o/r/issues/12",
  identity: {
    ...short.identity,
    kind: "issue",
    proof: { fetch: "github.com/o/r", route: "issues" },
  },
};
const dashed = (ref: string): Form => ({
  ref,
  identity: {
    version: 1,
    kind: "local",
    namespace: "r",
    local_id: ref,
    external: "unverified",
  },
});

const held = ({ ref, identity }: Form, over: Fields = {}): Fields =>
  receipt({ ref: cleanRef(ref), ref_identity: identity, ...over });
const of = (form: Form, over: Record<string, string | null> = {}): Partial<Case> => ({
  args: flags({ "--ref": form.ref, ...over }),
  ledger: lines(held(form)),
});
const sameRounds = ({ ref, identity }: Form, count: number): Fields[] =>
  Array.from({ length: count }, (_, at) =>
    round({
      ref: cleanRef(ref),
      ref_identity: identity,
      run_id: `run-${at}0`,
      round: at + 1,
      outcome: "findings",
    }),
  );
const noSettings = {
  "--provider": null,
  "--model": null,
  "--effort": null,
  "--service-tier": null,
};
const observed = {
  "observed.json": JSON.stringify({
    run: "run-1",
    provider: "claude",
    model: "claude-opus-5-5",
    effort: "high",
    service_tier: "default",
  }),
};

const answered: Case[] = [short, issue].flatMap((form) => [
  { name: `${form.ref} first bind`, ...of(form) },
  {
    name: `${form.ref} implementer`,
    args: flags({ "--ref": form.ref }),
    ledger: lines(held(form, { role: "implementer" })),
  },
  {
    name: `${form.ref} from an observation alone`,
    ...of(form, { ...noSettings, "--worker-run": null, "--observed": "observed.json" }),
    files: observed,
  },
  { name: `${form.ref} without settings`, ...of(form, { ...noSettings, "--harness": "t3" }) },
  {
    name: `${form.ref} --full`,
    args: [...flags({ "--ref": form.ref }), "--full"],
    ...ledger(form),
  },
  { name: `${form.ref} --repo-dir`, ...of(form, { "--repo-dir": "." }) },
  {
    name: `${form.ref} own rounds under the cap`,
    args: flags({ "--ref": form.ref }),
    ledger: lines(held(form), ...sameRounds(form, 2)),
  },
  { name: `${form.ref} replay of its bind`, ...of(form), before: flags({ "--ref": form.ref }) },
  {
    name: `${form.ref} ssh remote`,
    ...of(form),
    remote: "git@github.com:o/r.git",
  },
]);

function ledger(form: Form): Partial<Case> {
  return { ledger: lines(held(form)) };
}

const refused: Case[] = ["PR-12", "pr-12"].flatMap((ref) => {
  const form = dashed(ref);
  return [
    { name: `${ref} refusal`, ...of(form) },
    {
      name: `${ref} refusal for an implementer`,
      args: flags({ "--ref": ref }),
      ledger: lines(held(form, { role: "implementer" })),
    },
    {
      name: `${ref} refusal with --observed`,
      ...of(form, { "--observed": "observed.json" }),
      files: observed,
    },
    {
      name: `${ref} refusal from an observation alone`,
      ...of(form, { ...noSettings, "--worker-run": null, "--observed": "observed.json" }),
      files: observed,
    },
    {
      name: `${ref} refusal of another checkout`,
      ...of(form),
      remote: "https://github.com/o/s.git",
    },
  ];
});

const deferred = (name: string, form: Form, spec: Partial<Case> = {}): Case => ({
  name: `${form.ref} ${name}`,
  ...of(form),
  ...spec,
  defers: true,
});
const beside = (form: Form, row: Fields): Partial<Case> => ({
  ledger: lines(held(form), row),
});

const doubts: Case[] = [short, issue, dashed("PR-12")].flatMap((form) => [
  deferred("beside a round of another spelling", form, beside(form, round({ ref: "#12" }))),
  deferred(
    "beside another repository's round",
    form,
    beside(form, round({ repo: "s", ref: "#12", ref_identity: undefined })),
  ),
  deferred(
    "beside an identity correction",
    form,
    beside(form, { event: "identity-correction", repo: "r", ref: "x" }),
  ),
  deferred("with --repo-name", form, { args: flags({ "--ref": form.ref, "--repo-name": "r" }) }),
  deferred("with another ref's receipt identity", form, {
    ledger: lines(held(form, { ref_identity: { ...form.identity, item_id: "13", local_id: "x" } })),
  }),
  deferred("with legacy_item_refs", form, {
    files: {
      "assets.yaml": assets.replace(
        "preferences:\n",
        "preferences:\n  review:\n    legacy_item_refs: {}\n",
      ),
    },
  }),
]);

const guards: Case[] = [
  // `--full` may add Python's unresolved-input advisory.
  deferred("refusal --full", dashed("PR-12"), {
    args: [...flags({ "--ref": "PR-12" }), "--full"],
  }),
  deferred("of a final review", short, {
    args: [...flags({ "--ref": short.ref }), "--final-review"],
  }),
  deferred("of a checkout that does not prove it", short, {
    remote: "https://github.com/o/s.git",
  }),
  deferred("of a checkout that does not prove it", issue, {
    remote: "https://github.com/o/s.git",
  }),
  deferred("with rounds of its own", dashed("PR-12"), {
    ledger: lines(held(dashed("PR-12")), ...sameRounds(dashed("PR-12"), 3)),
  }),
  deferred("bound", dashed("PR-12"), {
    ledger: lines(held(dashed("PR-12")), held(dashed("PR-12"), { event: "select" })),
  }),
  deferred("with a git suffix", { ref: "o/r.git#12", identity: short.identity }),
  deferred("of another owner case", { ref: "O/r#12", identity: short.identity }),
  // Python answers these from the cap or a pause; the engine leaves them to it.
  ...[short, issue].map((form) =>
    deferred("paused by its plan", form, { files: paused("item A", form.ref) }),
  ),
];

// Python settles the gate; the engine leaves a held one to it, as for a pull URL.
const gated: Case[] = [short, issue].map((form) => ({
  name: `${form.ref} beside its own held dispatch-check`,
  ...of(form),
  before: flags({ "--ref": form.ref, "--effort": "low" }),
  defers: true,
}));

const capped: Case[] = [short, issue].map((form) => ({
  name: `${form.ref} at the cap`,
  args: flags({ "--ref": form.ref }),
  ledger: lines(held(form), ...sameRounds(form, 3)),
}));

await runCases([...answered, ...refused, ...doubts, ...guards, ...gated, ...capped]);
