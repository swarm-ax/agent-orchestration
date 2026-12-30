import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { runCases, tick } from "./harness.process.test.ts";

await runCases(
  [
    ["--bogus"],
    ["--snapshott=x", "--snapshott=y", "--bogus", "--another"],
    ["--asssets", "--reop", "--planz-dir", "--managd"],
    ["--full", "--minne", "owner", "extra"],
    ["a.json", "--unknown", "extra", "-x", "--frum=t3"],
    ["--unknown", "--from", "code", "listing.json"],
    ["--unknown", "--help"],
    ["--help=yes"],
    ["-h="],
    ["--unknown", "--snapshot"],
  ].map((args) => tick("syntax " + JSON.stringify(args), args)),
);

await runCases([
  tick(
    "honors the last explicit assets path",
    [
      "--assets=missing.yml",
      "--assets",
      "explicit.yaml",
      "--snapshot",
      "s.json",
      "--now",
      "2026-11-20T21:00:00Z",
    ],
    {
      files: { "explicit.yaml": "providers: []\n", "s.json": '{"threads":[]}\n' },
      dirs: ["plans"],
      mutates: true,
      vars: { AO_ALLOW_PYTHON: "0" },
    },
  ),
  tick("empty assets path", ["--assets", " "]),
  tick("empty checkout path", ["--repo-dir="]),
  tick("missing assets operand", ["--assets", "--full"]),
  tick("missing checkout operand", ["--repo-dir", "--full"]),
  tick("checkout alias last wins", ["--repo", "other", "--repo-d=.", "--assets=absent.yaml"]),
  tick("checkout policy hold", ["--repo-dir", "sub", "--assets", "explicit.yaml"], {
    dirs: ["sub/AGENTS.md"],
    files: { "explicit.yaml": "providers: [{id: codex, status: ok}]\n" },
    vars: { AO_ALLOW_PYTHON: "0" },
  }),
  tick("checkout missing policy symlink hold", ["--r=sub", "--assets=explicit.yaml"], {
    links: { "sub/AGENTS.md": "missing" },
    files: { "explicit.yaml": "providers: [{id: codex, status: ok}]\n" },
  }),
  tick("checkout unreadable policy mode hold", ["--repo-dir=sub", "--assets=explicit.yaml"], {
    chmods: { "sub/AGENTS.md": 0 },
    files: {
      "explicit.yaml": "providers: [{id: codex, status: ok}]\n",
      "sub/AGENTS.md": "# Policy\n",
    },
  }),
  tick(
    "nested checkout uses its own policy with Python disabled",
    [
      "--repo-dir",
      "sub",
      "--assets",
      "explicit.yaml",
      "--snapshot",
      "s.json",
      "--now",
      "2026-11-20T21:00:00Z",
    ],
    {
      files: {
        "explicit.yaml": "providers: []\n",
        "s.json": '{"threads":[]}\n',
        "sub/AGENTS.md":
          '# Policy\n\n## Agent orchestration policy\n- Board: {"nudge_timezone": "UTC"}\n',
      },
      dirs: ["plans"],
      mutates: true,
      vars: { AO_ALLOW_PYTHON: "0" },
    },
  ),
  tick(
    "nested checkout inherits enclosing git root policy with Python disabled",
    [
      "--repo",
      "nested/deep",
      "--assets",
      "explicit.yaml",
      "--snapshot",
      "s.json",
      "--now",
      "2026-11-20T21:00:00Z",
    ],
    {
      files: {
        "explicit.yaml": "providers: []\n",
        "s.json": '{"threads":[]}\n',
        "nested/.git/HEAD": "ref: refs/heads/main\n",
        "nested/AGENTS.md":
          '# Policy\n\n## Agent orchestration policy\n- Usage: {"flag_unapproved_fast": false}\n',
      },
      dirs: ["plans", "nested/.git/objects", "nested/.git/refs", "nested/deep"],
      mutates: true,
      vars: { AO_ALLOW_PYTHON: "0" },
    },
  ),
]);

await test("the CLI reads the selected assets with Python disabled", () => {
  const dir = mkdtempSync(join(tmpdir(), "tick-cli-"));
  try {
    mkdirSync(join(dir, "alternate", "plans"), { recursive: true });
    writeFileSync(join(dir, "alternate", "assets.yaml"), "providers: []\n");
    writeFileSync(join(dir, "snapshot.json"), '{"threads":[]}\n');
    const cli = fileURLToPath(new URL("../../cli.ts", import.meta.url));
    const result = spawnSync(
      process.execPath,
      [
        cli,
        "tick",
        "--assets",
        "./alternate/assets.yaml",
        "--snapshot",
        "snapshot.json",
        "--now",
        "2026-11-20T21:00:00Z",
      ],
      {
        cwd: dir,
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          LANG: "C.UTF-8",
          AO_ENGINE: "ts",
          AO_ALLOW_PYTHON: "0",
        },
        encoding: "utf8",
        timeout: 10_000,
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "conversations: no in-progress items\naction: none\n");
    assert.equal(result.stderr, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
