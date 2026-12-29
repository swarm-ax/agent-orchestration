import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { parseAst, walkClosure } from "../../tooling/engine-source-hash.ts";
import { STATIC_REASON_JSON } from "./record-reason-catalog.ts";

type Ast = ReturnType<typeof parseAst>["program"];

function isAst(value: unknown): value is Ast {
  return typeof value === "object" && value !== null && "type" in value;
}

function* calls(node: Ast): Generator<Ast> {
  if (node.type === "CallExpression") yield node;
  for (const value of Object.values(node)) {
    if (isAst(value)) yield* calls(value);
    else if (Array.isArray(value))
      for (const child of value as unknown[]) if (isAst(child)) yield* calls(child);
  }
}

function deferLiteral(call: Ast): string | undefined {
  const callee = call.callee;
  if (!isAst(callee) || !Array.isArray(call.arguments)) return undefined;
  const target =
    callee.type === "MemberExpression" && callee.computed === false ? callee.property : callee;
  if (!isAst(target) || target.type !== "Identifier" || target.name !== "deferNow")
    return undefined;
  const [argument] = call.arguments as unknown[];
  if (isAst(argument) && argument.type === "Literal" && typeof argument.value === "string")
    return argument.value;
  return undefined;
}

void test("registers deferNow string literals in wired command modules", () => {
  const root = join(import.meta.dirname, "../..");
  const files = new Map(
    globSync("src/**/*.ts", { cwd: root, exclude: ["**/*.test.ts"] }).map((file) => [
      file,
      () => readFileSync(join(root, file), "utf8"),
    ]),
  );
  const wired = new Set<string>();
  for (const entry of ["wire-node.ts", "wire-native.ts"])
    walkClosure(`src/slice-router/${entry}`, { files }, wired);

  const catalog = new Set(JSON.parse(STATIC_REASON_JSON) as string[]);
  const missing = new Set<string>();
  for (const file of wired) {
    const read = files.get(file);
    if (read === undefined || !file.startsWith("src/commands")) continue;
    for (const call of calls(parseAst(read(), file).program)) {
      const reason = deferLiteral(call);
      // The board advisory reason is tracked in PR #2705.
      if (
        file === "src/commands/board/board-advisories.ts" &&
        reason === "board review advisory text needs Python"
      )
        continue;
      if (reason !== undefined && !catalog.has(reason))
        missing.add(`engine/${file}: ${JSON.stringify(reason)}`);
    }
  }
  assert.equal(
    missing.size,
    0,
    `Register these reasons in engine/src/slice-router/record-reason-catalog.ts:\n${[...missing].sort().join("\n")}`,
  );
});
