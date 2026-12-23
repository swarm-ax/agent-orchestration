// `defer` and `escalate` refusals over a plain assets.yaml: handled cases match orch.py and write
// nothing; every verdict, and any state Python reads first, hands over.
import { assets, compare, plain, pool, type Case } from "./select-sandbox.process.test.ts";

const known = "claude:claude-opus-5-5,codex:gpt-6-2-sol";
const worker = ["--complexity", "standard", "--risk", "low"];
const verdict = ["--ref", "PR-1", ...worker, "--available", known];

const dfr = (name: string, args: string[], extra: Partial<Case> = {}): Case => ({
  name: "defer " + name,
  command: "defer",
  args,
  assets: plain,
  ...extra,
});

type Over = {
  role?: string;
  ref?: string;
  current?: string;
  cause?: string;
  available?: string;
  more?: string[];
};
const esc = (name: string, over: Over, extra: Partial<Case> = {}): Case => ({
  name: "escalate " + name,
  command: "escalate",
  args: [
    "--role",
    over.role ?? "implementer",
    "--ref",
    over.ref ?? "PR-42",
    "--current",
    over.current ?? "codex:gpt-6-2-sol@medium",
    "--cause",
    over.cause ?? "rework",
    "--available",
    over.available ?? known,
    ...(over.more ?? []),
  ],
  assets: plain,
  ...extra,
});

const reviewer = { role: "reviewer", more: [...worker, "--implementer", "claude-opus-5-5"] };

const handled: Case[] = [
  dfr("ref required", ["--ref", ""]),
  dfr("needs without user-hold", ["--ref", "X", "--needs", "T2"]),
  dfr("worker tier required", ["--ref", "X"]),
  dfr("blank available", ["--ref", "X", ...worker, "--available", " , "]),
  dfr("reviewer needs implementer", [...verdict, "--role", "reviewer"]),
  dfr("implementer refuses implementer", [
    ...verdict,
    "--role",
    "implementer",
    "--implementer",
    "x",
  ]),
  dfr("coordination is for orchestrators", [...verdict, "--coordination", "1"]),
  dfr("orchestrator refuses worker flags", [...verdict, "--role", "orchestrator"]),
  dfr("orchestrator needs coordination", [
    "--ref",
    "X",
    "--role",
    "orchestrator",
    "--available",
    known,
  ]),
  dfr("tier floors and an exhausted pool", ["--ref", "X"], {
    assets:
      assets(pool("codex", "exhausted_until: 2099-01-01T00:00:00+00:00")) +
      "preferences:\n  tier_floors:\n    T2: 30\n",
  }),
  esc("no offers", { available: "," }),
  esc("bad entry", { available: known + ",broken" }),
  esc("unparseable rung", { current: "codex:gpt-6-2-sol" }),
  esc("unknown model", { current: "codex:no-such-model@high" }),
  esc("empty ref", { ref: "" }),
  esc("tier required", {}),
  esc("risk required", { more: ["--complexity", "hard"] }),
  esc("coordination required", { role: "orchestrator" }),
  esc("orchestrator findings need a count", { role: "orchestrator", cause: "findings" }),
  esc("reviewer findings need a count", { ...reviewer, cause: "findings" }),
  esc("reviewer needs implementer", { role: "reviewer", more: worker }),
  esc("unknown implementer", {
    role: "reviewer",
    more: [...worker, "--implementer", "no-such-model"],
  }),
  esc("model not offered", { current: "codex:claude-opus-5-5@high", more: worker }),
  esc("provider not offered", { current: "other:gpt-6-2-sol@high", more: worker }),
  esc("reviewer rung not offered", { ...reviewer, current: "other:gpt-6-2-sol@high" }),
  esc("orchestrator rung not offered", {
    role: "orchestrator",
    current: "other:gpt-6-2-sol@high",
    more: ["--coordination", "1"],
  }),
  esc("dry run keeps the refusal", { more: ["--dry-run"] }),
  esc(
    "a harness thread and a git directory",
    {},
    {
      env: { T3CODE_THREAD_ID: "t", GIT_DIR: "/no-such", GIT_COMMON_DIR: "/no-such" },
    },
  ),
];

const deferred: Case[] = [
  dfr("a verdict runs the gate", verdict),
  dfr("user hold writes", ["--ref", "X", "--user-hold", "--needs", "T2"]),
  dfr("plans directory", ["--ref", "X"], { home: { "plans/a.md": "# a\n" } }),
  dfr("ledger", ["--ref", "X"], { home: { "ledger.jsonl": "" } }),
  dfr("rotated ledger", ["--ref", "X"], { home: { "ledger-2026.jsonl": "" } }),
  dfr("local catalog", ["--ref", "X"], { home: { "catalog.local.yaml": "models: []\n" } }),
  dfr("provider warning", ["--ref", "X"], { assets: assets(pool("codex", "tpm_limit: 0")) }),
  dfr("duplicate provider", ["--ref", "X", "--available", known], {
    assets: assets(pool("codex"), pool("Codex")),
  }),
  dfr("large tier floor", ["--ref", "X"], {
    assets: plain + "preferences:\n  tier_floors:\n    T2: 2147483648\n",
  }),
  dfr("trailing slash", ["--ref", "X"], { assetsAt: "assets.yaml/" }),
  dfr("parent in the assets path", ["--ref", "X"], { assetsAt: "x/../assets.yaml" }),
  dfr("parent in the working directory", ["--ref", "X"], {
    cwd: "sub/..",
    files: { "sub/a": "" },
  }),
  dfr("assets is a directory", ["--ref", "X"], { assetsAt: "." }),
  esc("a rung is a decision", { more: worker }),
  esc("an equivalent spelling is offered", { current: "codex/GPT-6.2 Sol@high", more: worker }),
  esc("reviewer decision", reviewer),
  esc("implementer findings read the ledger", { cause: "findings", more: worker }),
  esc("non-ASCII implementer", {
    role: "reviewer",
    more: [...worker, "--implementer", "opus\u00e9"],
  }),
  esc("local catalog", {}, { home: { "catalog.local.yaml": "models: []\n" } }),
  esc("ledger", {}, { home: { "ledger.jsonl": "" } }),
  esc("provider warning", {}, { assets: assets(pool("codex", "tpm_limit: 0")) }),
];

await compare(handled, deferred);
