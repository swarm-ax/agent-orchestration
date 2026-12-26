import { compare, plain, type Case } from "./select-sandbox.process.test.ts";

const offers = "claude:claude-opus-5-5,codex:gpt-6-2-sol";
const work = ["--complexity", "standard", "--risk", "low"];
const omit = "--exclude-provider";
const row = (name: string, flags: string[], pairs = offers): Case => ({
  name,
  args: ["--available", pairs, ...flags],
  assets: plain,
});

await compare(
  [
    row("repeated exclusion", [...work, omit, "claude", omit + "=other", omit, "other"]),
    row("exact provider spelling", [...work, omit, "CLAUDE", omit + "=", omit, " claude"]),
    row("implicit reviewer", [...work, "--implementer", "claude-opus-5-5", omit, "claude"]),
    row("explicit reviewer", [
      ...work,
      "--role",
      "reviewer",
      "--implementer",
      "claude-opus-5-5",
      omit + "=claude",
    ]),
    row("orchestrator ladder", ["--role", "orchestrator", "--coordination", "1", omit, "claude"]),
    row("malformed excluded pair", [...work, omit, "bad"], offers + ",bad:"),
    row("missing exclusion", [...work, omit]),
    row("stacked surface", [...work, "--surface-rule", "stacked", omit, "codex"]),
    row("all excluded", [...work, omit, "claude", omit + "=codex"]),
    {
      ...row("all excluded before role checks", [
        "--role",
        "reviewer",
        omit,
        "claude",
        omit + "=codex",
      ]),
      assets: null,
    },
  ],
  [
    {
      ...row("value is a flag", [...work, omit, "--full"]),
      reason: "flag value needs argparse",
      python: "expected one argument",
    },
    {
      ...row("abbreviated exclusion", [...work, "--exclude-prov", "claude"]),
      reason: "flag needs argparse",
      python: "dispatch",
    },
  ],
);
