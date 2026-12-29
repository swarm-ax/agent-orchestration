// Pure TypeScript tests ported from tests/test_review_round_diagnostics.py.
// The evidence index/URL/slug test is intentionally omitted here because reviewed-range.ts defers
// non-pointer --evidence values to Python (covered in reviewed-range.process.test.ts).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { PyValueError } from "../landing/forge/errors.ts";
import { reviewIdentity, type IdentityPorts } from "./review-identity.ts";

const root = mkdtempSync(join(tmpdir(), "review-round-diag-"));
after(() => rmSync(root, { recursive: true, force: true }));

function withLocalCatalog(name: string, yaml: string): IdentityPorts {
  const dir = join(root, name);
  const assetsPath = join(dir, "assets.yaml");
  const localCatalog = join(dir, "catalog.local.yaml");
  writeFileSync(assetsPath, "version: 1\nproviders: []\n");
  writeFileSync(localCatalog, yaml);
  return {
    repoDir: dir,
    ap: assetsPath,
    assets: () => new Map([["providers", []]]),
    fixCommand: () => "fix",
  };
}

function reject(
  fields: Readonly<Record<string, unknown>>,
  ports: IdentityPorts,
  details: readonly string[],
  absent: readonly string[] = [],
): string {
  let message = "";
  assert.throws(
    () => reviewIdentity(fields, "repo", "PR-7", ports),
    (error: unknown) => {
      assert.ok(error instanceof PyValueError);
      message = error.message;
      return true;
    },
  );
  for (const detail of details) {
    assert.ok(message.includes(detail), `expected ${JSON.stringify(detail)} in ${message}`);
  }
  for (const value of absent) {
    assert.ok(!message.includes(value), `did not expect ${JSON.stringify(value)} in ${message}`);
  }
  return message;
}

void test("identity reports only the failing field", async () => {
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(root, "only-failing"), { recursive: true });
  const ports = withLocalCatalog("only-failing", "models: []\n");
  const head = "a".repeat(40);
  const reviewer = "pool-b:claude-sonnet-5-5@high";
  const implementer = "gpt-6-2-sol";
  const cases: readonly (readonly [string, string, readonly string[], string])[] = [
    ["head", "short-sha", [reviewer, implementer], "full reviewed commit SHA"],
    ["reviewer", "bad-reviewer", [head, implementer], "P:M@E"],
    ["implementer", "invalid-model", [head, reviewer], "catalog model ID"],
  ];
  for (const [flag, bad, valid, detail] of cases) {
    const fields: Record<string, unknown> = { head, reviewer, implementer };
    fields[flag] = bad;
    reject(fields, ports, [`--${flag}`, bad, detail], valid);
  }
});

void test("suggests unique model using local aliases", async () => {
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(root, "unique-alias"), { recursive: true });
  const ports = withLocalCatalog(
    "unique-alias",
    "models:\n  - id: gpt-6-2-sol\n    aliases: [local-review-alpha]\n",
  );
  reject(
    {
      head: "a".repeat(40),
      reviewer: "pool-b:local-review@high",
      implementer: "gpt-6-2-sol",
    },
    ports,
    ["pool-b:local-review@high", "pool-b:gpt-6-2-sol@high"],
  );
  reject(
    {
      head: "a".repeat(40),
      reviewer: "pool-b:claude-sonnet-5-5@high",
      implementer: "local-review",
    },
    ports,
    ["local-review", "--implementer gpt-6-2-sol"],
  );
});

void test("ambiguous aliases do not suggest a model", async () => {
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(root, "ambig-alias"), { recursive: true });
  const ports = withLocalCatalog(
    "ambig-alias",
    "models:\n" +
      "  - id: gpt-6-2-sol\n    aliases: [local-review-alpha]\n" +
      "  - id: claude-sonnet-5-5\n    aliases: [local-review-beta]\n",
  );
  reject(
    {
      head: "a".repeat(40),
      reviewer: "pool-b:local-review@high",
      implementer: "gpt-6-2-sol",
    },
    ports,
    ["pool-b:local-review@high", "dispatch receipt"],
    ["replace with"],
  );
});

void test("does not suggest short or numeric model queries", async () => {
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(root, "short-num"), { recursive: true });
  const ports = withLocalCatalog(
    "short-num",
    "models:\n  - id: gpt-6-2-sol\n    aliases: [alpha-ab-1234]\n",
  );
  for (const query of ["ab", "1234", "6"]) {
    const reviewer = `pool-b:${query}@high`;
    reject(
      { head: "a".repeat(40), reviewer, implementer: "gpt-6-2-sol" },
      ports,
      [reviewer, "dispatch receipt"],
      ["replace with"],
    );
  }
});
