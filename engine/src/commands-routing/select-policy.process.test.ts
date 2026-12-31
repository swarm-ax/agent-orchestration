import assert from "node:assert/strict";
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { fixture } from "../../tooling/parity/select-journal-fixture.ts";
import { loadSelectHost } from "./select-host.ts";
import { selectJournal } from "./select-journal.ts";
import { compare, plain } from "./select-sandbox.process.test.ts";

// Ranking reads replacement text and regular policy links. A broken active link holds.
// Plain item queries can use cwd outside Git. Receipts, gate updates, unusual checkouts
// and special files still defer. Neither path may create a lock or mutate the sandbox.
const args = ["--complexity", "standard", "--risk", "low", "--available", "codex:gpt-6-2-sol"];
const tracked = [...args, "--ref", "task"];
await compare(
  [
    { name: "working directory outside Git", args: tracked, assets: plain, python: "dispatch" },
    {
      name: "Latin-1 policy at checkout root",
      args,
      assets: plain,
      git: true,
      home: { "../work/AGENTS.md": Buffer.from("# Café\n", "latin1") },
      files: { "sub/file": "" },
      cwd: "sub",
    },
    {
      name: "linked policy for a tracked task",
      args: tracked,
      assets: plain,
      git: true,
      files: { "policy.md": "## Orchestration\n- Repo-name: orchard\n" },
      links: { "../work/AGENTS.md": "policy.md" },
    },
    {
      name: "broken policy link",
      args,
      assets: plain,
      git: true,
      links: { "../work/AGENTS.md": "missing" },
      python: "policy --check",
    },
  ],
  [
    ...[
      args,
      [...args, "--role", "reviewer", "--implementer", "claude-opus-5-5"],
      [...args, "--role", "orchestrator", "--coordination", "1"],
    ].flatMap((call, i) =>
      [
        plain.replace("ok", "bogus"),
        plain + "    policy: bogus\n",
        "providers: bad\n",
        plain.replace("claude", "codex"),
        plain + "    aliases: [claude]\n",
      ].map((assets, j) => ({
        name: "broken policy after invalid assets " + i + "-" + j,
        args: call,
        assets,
        links: { "../work/AGENTS.md": "missing" },
        python: "action:",
      })),
    ),
    {
      name: "broken primary with invalid encoding",
      files: { ".agents/file": "" },
      args,
      assets: null,
      home: { "assets.yaml": Buffer.from([255]) },
      links: { "../work/.agents/orchestration.md": "missing" },
    },
    {
      name: "broken policy with directory assets",
      args,
      assets: null,
      home: { "assets.yaml/file": "" },
      links: { "../work/AGENTS.md": "missing" },
    },
    {
      name: "broken policy without assets",
      args,
      assets: null,
      links: { "../work/AGENTS.md": "missing" },
      python: "policy --check",
    },
    {
      name: "broken policy before malformed offers",
      args: ["--available", "broken"],
      assets: plain,
      links: { "../work/AGENTS.md": "missing" },
      python: "policy --check",
    },
    {
      name: "rotated ledger without active file",
      args: tracked,
      assets: plain,
      home: { "ledger.jsonl.archive-0000000000000001": "" },
      reason: "selection cache update",
    },
    {
      name: "empty active ledger still populates the cache",
      args: tracked,
      assets: plain,
      home: { "ledger.jsonl": "" },
      reason: "selection cache update",
    },
    {
      name: "an existing gate outside Git",
      args: tracked,
      assets: plain,
      home: { "ledger.jsonl.gates.json": "{}" },
      reason: "query requires a gate update",
    },
    {
      name: "outside receipt remains on the locking route",
      args: [...tracked, "--run-id", "selection"],
      assets: plain,
    },
    {
      name: "a bare checkout marker",
      args: tracked,
      assets: plain,
      files: { HEAD: "ref: refs/heads/main" },
    },
    {
      name: "policy link to a directory",
      args,
      assets: plain,
      links: { "../work/AGENTS.md": "." },
    },
    {
      name: "linked policy cannot skip board validation",
      args: tracked,
      assets: plain,
      git: true,
      files: {
        "policy.md": '## Orchestration\n- Board: {"state_prefixes":{"needs-owner":["decide"]}}\n',
      },
      links: { "../work/AGENTS.md": "policy.md" },
      reason: "repository policy overrides Board options",
    },
  ],
);

for (const change of ["create checkout", "replace link", "remove target", "edit target"]) {
  await test("query snapshot rejects " + change, () =>
    fixture((b) => {
      const link = join(b.work, "AGENTS.md");
      const target = join(b.work, "policy");
      rmSync(join(b.work, ".git"), { recursive: true });
      renameSync(link, target);
      symlinkSync(target, link);
      b.env.env = { ...b.env.env, AO_LEDGER_CACHE: "0" };
      const host = loadSelectHost(b.env, "", undefined, {
        inputs: selectJournal(),
        tracked: { harness: "t3", readOnly: true },
      });
      assert.equal(host.queryOnly, true);
      if (change === "create checkout") mkdirSync(join(b.work, ".git"));
      if (change === "replace link") {
        rmSync(link);
        writeFileSync(link, "# Other");
      }
      if (change === "remove target") rmSync(target);
      if (change === "edit target") writeFileSync(target, "# New");
      assert.equal(host.journal.verify(), false);
    }),
  );
}
