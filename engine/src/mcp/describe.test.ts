import assert from "node:assert/strict";
import test from "node:test";

import { describe } from "./describe.ts";
import { ToolInputError } from "./ops.ts";

const reply = (stdout: string) => () =>
  Promise.resolve({ jsonrpc: "2.0", id: 1, result: { status: 0, stdout, stderr: "" } });

const parseHelp = (text: string) => describe("demo", reply(text));

const help = [
  "usage: orch.py demo <plan> [options]",
  "",
  "positional arguments:",
  "  plan                     plan file or slug",
  "  id                       item ID, or a plan",
  "                           for item modes",
  "",
  "options:",
  "  -h, --help               show this help message and exit",
  "  --assets ASSETS",
  "  --repo, --repo-name NAME  canonical repo name",
  "  --role {implementer,reviewer}  default: implementer",
  "                           wrapped description",
  "  --paths PATH [PATH ...]  changed paths",
  "",
  "example: python3 scripts/orch.py demo q.md",
].join("\n");

await test("help text becomes typed positionals and options", async () => {
  const parsed = await parseHelp(help);
  assert.equal(parsed.usage, "usage: orch.py demo <plan> [options]");
  assert.deepEqual(parsed.arguments, [
    { name: "plan", description: "plan file or slug" },
    { name: "id", description: "item ID, or a plan for item modes" },
  ]);
  assert.deepEqual(parsed.options, [
    { flags: ["-h", "--help"], description: "show this help message and exit" },
    { flags: ["--assets"], metavar: "ASSETS", description: "" },
    { flags: ["--repo", "--repo-name"], metavar: "NAME", description: "canonical repo name" },
    {
      flags: ["--role"],
      metavar: "{implementer,reviewer}",
      choices: ["implementer", "reviewer"],
      description: "default: implementer wrapped description",
    },
    { flags: ["--paths"], metavar: "PATH [PATH ...]", description: "changed paths" },
  ]);
});

await test("help without an options header still yields every flag", async () => {
  const parsed = await parseHelp(
    "usage: orch.py x (scale: --full --help)\n  -h, --help  show help\n  --repo REPO  (required) name\n",
  );
  assert.deepEqual(
    (parsed.options as { flags: string[] }[]).map((option) => option.flags),
    [["-h", "--help"], ["--repo"]],
  );
});

await test("describe resolves an op to its command and adds the inline mapping", async () => {
  const requests: unknown[] = [];
  const send = (request: unknown) => {
    requests.push(request);
    return Promise.resolve({
      jsonrpc: "2.0",
      id: 1,
      result: { status: 0, stdout: help, stderr: "" },
    });
  };
  const described = await describe("land_check", send);
  assert.deepEqual(requests, [
    { jsonrpc: "2.0", id: 1, method: "query", params: { command: "land-check", argv: ["--help"] } },
  ]);
  assert.equal(described.command, "land-check");
  assert.deepEqual(described.inline, {
    ref: "--ref",
    risk: "--risk",
    head: "--head",
    repo: "--repo",
    available: "--available",
  });
  const rare = await describe("followups", send);
  assert.equal("inline" in rare, false);
});

await test("describe refuses names that are not commands", async () => {
  const send = () =>
    Promise.resolve({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Invalid params" } });
  await assert.rejects(
    describe("nope", send),
    (error) => error instanceof ToolInputError && error.message.includes("not a CLI command"),
  );
  for (const name of ["../x", "a b", "--help", "A", ""]) {
    await assert.rejects(
      describe(name, send),
      (error) => error instanceof ToolInputError && error.message.includes("op or CLI command"),
    );
  }
});
