import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { checkConsumerRefs } from "./consumer-refs.ts";

const TARGET = "maintainers/sample-skill";

function withLedger(
  rows: readonly Record<string, unknown>[],
  run: (ledgerPath: string) => void,
): void {
  const dir = mkdtempSync(join(tmpdir(), "consumer-refs-"));
  const ledger = join(dir, "ledger.jsonl");
  writeFileSync(ledger, rows.map((row) => JSON.stringify(row) + "\n").join(""));
  try {
    run(ledger);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

void test("consumer reference forms are rejected in both fields", () => {
  const forms = [
    "team/demo-app",
    "https://github.com/team/demo-app`",
    "https://github.com/team/demo-app*",
    "https://github.com/team/demo-app'",
    'https://github.com/team/demo-app"',
    "https://github.com/team/demo-app:",
    "https://github.com/team/demo-app;",
    "https://github.com/team/demo-app!",
    "https://github.com/team/demo-app|",
    "https://github.com/team/demo-app_",
    "www.github.com/team/demo-app",
    "github.com/team/demo-app",
    "git@github.com:team/demo-app.git",
    "api.github.com/repos/team/demo-app",
    "raw.githubusercontent.com/team/demo-app/main/file",
    "team/demo-app@abc123",
    "_team/demo-app#12_",
  ];
  withLedger([], (ledger) => {
    for (const field of ["title", "body"] as const) {
      for (const span of forms) {
        assert.throws(
          () =>
            checkConsumerRefs(
              ledger,
              "team/demo-app",
              TARGET,
              field === "title" ? span : "clean",
              field === "body" ? span : "clean",
              {},
            ),
          (err: unknown) => err instanceof Error && err.message.includes(`remove ${span}`),
          `${field}: ${span}`,
        );
      }
    }
  });
});

void test("upstream tracker reference is allowed", () => {
  withLedger(
    [
      {
        event: "retro-upstream",
        repo: "sample-skill",
        ref: "https://github.com/maintainers/sample-skill/issues/3",
      },
    ],
    (ledger) => {
      assert.doesNotThrow(() =>
        checkConsumerRefs(
          ledger,
          "team/demo-app",
          TARGET,
          "clean",
          "maintainers/sample-skill#3",
          {},
        ),
      );
    },
  );
});

void test("other repository names are allowed", () => {
  withLedger([], (ledger) => {
    for (const name of [
      "https://github.com/team/demo-app.github.io",
      "https://github.com/team/demo-app.js",
    ]) {
      assert.doesNotThrow(() =>
        checkConsumerRefs(ledger, "team/demo-app", TARGET, "clean", name, {}),
      );
    }
  });
});

void test("reference action strips control characters", () => {
  withLedger([{ event: "retro", phase: "start", repo: "demo-app", claim: "c1" }], (ledger) => {
    assert.throws(
      () =>
        checkConsumerRefs(
          ledger,
          "team/demo-app",
          TARGET,
          "clean",
          "\x1b[31mteam/demo-app#12\x00",
          {},
        ),
      (err: unknown) =>
        err instanceof Error && !err.message.includes("\x1b") && !err.message.includes("\x00"),
    );
  });
});

void test("unowned names only match explicit github references", () => {
  const rows = ["scripts", "plans", "app", "docs", ""].map((repo) => ({
    event: "friction",
    repo,
    note: "example",
  }));
  const aliases = { automation: "app" };
  withLedger(rows, (ledger) => {
    for (const clean of [
      "skills/agent-orchestration/scripts/orch.py",
      "src/app",
      "home/automation",
      "~/.config/agent-orchestration/plans/",
      "python3 skills/agent-orchestration/scripts/orch.py check",
      "docs/testing/readme.md",
      "maintainers/sample-skill#3",
    ]) {
      assert.doesNotThrow(() =>
        checkConsumerRefs(ledger, "team/demo-app", TARGET, "clean", clean, aliases),
      );
    }
    for (const name of ["scripts", "plans", "app", "docs", "automation"]) {
      for (const ref of [
        `github.com/anyone/${name}`,
        `anyone/${name}#3`,
        `anyone/${name}@1a2b3c4`,
      ]) {
        const expectedEntry = name === "automation" ? "app" : name;
        assert.throws(
          () => checkConsumerRefs(ledger, "team/demo-app", TARGET, "clean", ref, aliases),
          (err: unknown) =>
            err instanceof Error && err.message.includes(`ledger entry: ${expectedEntry}`),
          ref,
        );
      }
    }
    for (const prefix of [
      "www.github.com/",
      "redirect.github.com/",
      "api.github.com/repos/",
      "raw.githubusercontent.com/",
      "git@github.com:",
    ]) {
      assert.throws(() =>
        checkConsumerRefs(
          ledger,
          "team/demo-app",
          TARGET,
          "clean",
          prefix + "anyone/scripts",
          aliases,
        ),
      );
    }
  });
});

void test("markdown underscores wiki and control characters", () => {
  withLedger(
    [{ event: "friction", repo: "private-org/private-app", note: "example" }],
    (ledger) => {
      for (const ref of [
        "__team/demo-app__",
        "__private-org/private-app__",
        "__private-org/private-app#3__",
        "__https://github.com/private-org/private-app__",
        "team/demo-app.wiki",
        "github.com/private-org/private-app.wiki.git",
      ]) {
        assert.throws(
          () => checkConsumerRefs(ledger, "team/demo-app", TARGET, "clean", ref, {}),
          Error,
          ref,
        );
      }
      assert.throws(
        () =>
          checkConsumerRefs(
            ledger,
            "team/demo-app",
            TARGET,
            "clean",
            "\u0085\u202e\u2066team/demo-app#3\u009f\u202a\u2069",
            {},
          ),
        (err: unknown) =>
          err instanceof Error &&
          ["\u0085", "\u009f", "\u202a", "\u202e", "\u2066", "\u2069"].every(
            (ch) => !err.message.includes(ch),
          ),
      );
    },
  );
});
