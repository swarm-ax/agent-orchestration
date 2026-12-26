import assert from "node:assert/strict";
import {
  globSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";

import { scratchRoot } from "../../tooling/scratch-root.ts";

if (!process.argv.includes("--refresh"))
  void test("dispatch records fixed reasons and known flag names without argument values", async () => {
    const { recordCall } = await import("./record.ts");
    const root = mkdtempSync(join(scratchRoot(), "record-reasons-"));
    try {
      const env = { XDG_STATE_HOME: root };
      const argv = ["dispatch-check", "--executed-model=private-model", "--ref", "private-ref"];
      const reasons = [
        "observed or resumed",
        "harness overlays",
        "repository name needs the derivation rules",
        "flag needs argparse",
        "reviewer selection: cannot read /private/path",
        "unexpected /private/path",
      ];
      for (const defer of reasons) recordCall(env, argv, Date.now(), { defer });
      const dir = join(root, "agent-orchestration", "engine-calls");
      const rows = readdirSync(dir).flatMap((file) =>
        readFileSync(join(dir, file), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { flags: string[]; defer: string }),
      );
      assert.deepEqual(
        rows.map((row) => row.defer),
        [
          "observed or resumed",
          "harness overlays",
          "repository name needs the derivation rules",
          "flag needs argparse",
          "catalog-unreadable",
          "other",
        ],
      );
      for (const row of rows) assert.deepEqual(row.flags, ["--executed-model", "--ref"]);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

type Ast = { type: string; start: number; end: number; [key: string]: unknown };
type Parse = (file: string, source: string) => { program: Ast };

const engine = join(import.meta.dirname, "../..");
const catalogPath = join(import.meta.dirname, "record-reason-catalog.ts");
// Existing dynamic diagnostics still reach the command as before. Only fixed messages are registered.
const legacyPath = join(import.meta.dirname, "record-dynamic-reasons.test.json");
const helperNames = new Set(["Defer", "Deferral", "defer", "deferNow"]);
const ast = (node: unknown): node is Ast =>
  typeof node === "object" && node !== null && "type" in node && typeof node.type === "string";
const nodes = (value: unknown): Ast[] => (Array.isArray(value) ? value.filter(ast) : []);
const literal = (node: unknown): string | undefined => {
  if (!ast(node)) return undefined;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type !== "TemplateLiteral" || nodes(node.expressions).length > 0) return undefined;
  const value = nodes(node.quasis)[0]?.value;
  return typeof value === "object" &&
    value !== null &&
    "cooked" in value &&
    typeof value.cooked === "string"
    ? value.cooked
    : undefined;
};

function property(node: Ast, name: string): Ast | undefined {
  const prop = nodes(node.properties).find(
    ({ key }) => ast(key) && (key.name === name || key.value === name),
  );
  return ast(prop?.value) ? prop.value : undefined;
}

function reason(node: Ast): Ast | undefined {
  if (
    (node.type === "CallExpression" || node.type === "NewExpression") &&
    ast(node.callee) &&
    typeof node.callee.name === "string" &&
    helperNames.has(node.callee.name)
  )
    return nodes(node.arguments)[0];
  if (node.type !== "ObjectExpression") return undefined;
  const status = literal(property(node, "status")) ?? literal(property(node, "kind"));
  const runtime = literal(property(node, "runtime"));
  if (status === "defer" || runtime === "python-bridge") return property(node, "reason");
  return property(node, "defer");
}

function visit(node: Ast, use: (node: Ast) => void): void {
  use(node);
  for (const value of Object.values(node)) {
    if (ast(value)) visit(value, use);
    else if (Array.isArray(value)) for (const item of nodes(value)) visit(item, use);
  }
}

function constants(program: Ast): Map<string, string> {
  const fixed = new Map<string, string>();
  for (const statement of nodes(program.body)) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (
      !ast(declaration) ||
      declaration.type !== "VariableDeclaration" ||
      declaration.kind !== "const"
    )
      continue;
    for (const { id, init } of nodes(declaration.declarations)) {
      const text = literal(init);
      if (ast(id) && typeof id.name === "string" && text !== undefined) fixed.set(id.name, text);
    }
  }
  return fixed;
}

function arms(node: Ast): Ast[] {
  if (
    (node.type === "TSAsExpression" || node.type === "ParenthesizedExpression") &&
    ast(node.expression)
  )
    return arms(node.expression);
  if (node.type === "ConditionalExpression" && ast(node.consequent) && ast(node.alternate))
    return [...arms(node.consequent), ...arms(node.alternate)];
  if (node.type === "LogicalExpression" && ast(node.left) && ast(node.right))
    return [...arms(node.left), ...arms(node.right)];
  return [node];
}

function inventory() {
  const knip = realpathSync(join(engine, "node_modules/knip/package.json"));
  const { parseSync } = createRequire(knip)("oxc-parser") as { parseSync: Parse };
  const fixed = new Set<string>();
  const interpolated = new Set<string>();
  const files = globSync("src/**/*.ts", { cwd: engine }).filter(
    (file) => !file.endsWith(".test.ts"),
  );
  for (const file of files) {
    const source = readFileSync(join(engine, file), "utf8");
    if (!["Defer", "defer", "python-bridge"].some((word) => source.includes(word))) continue;
    const { program } = parseSync(file, source);
    const declared = constants(program);
    visit(program, (node) => {
      const first = reason(node);
      if (first === undefined) return;
      for (const value of arms(first)) {
        const text =
          value.type === "Identifier" && typeof value.name === "string"
            ? declared.get(value.name)
            : literal(value);
        if (text !== undefined) fixed.add(text);
        else if (value.type === "TemplateLiteral")
          interpolated.add(file + " " + source.slice(value.start, value.end));
      }
    });
  }
  return { fixed: [...fixed].sort(), interpolated: [...interpolated].sort() };
}

function render(reasons: readonly string[]): string {
  const lines: string[] = [];
  let line = "";
  for (const text of reasons) {
    const quoted = JSON.stringify(text).replaceAll("`", "\\u0060").replaceAll("$", "\\u0024");
    if (line !== "" && line.length + quoted.length > 137) {
      lines.push(line);
      line = "";
    }
    line += (line === "" ? "  " : ", ") + quoted;
  }
  if (line !== "") lines.push(line);
  return (
    "// Generated by record-reasons.test.ts --refresh. Do not edit.\n" +
    "export const STATIC_REASON_JSON = String.raw`[\n" +
    lines.join(",\n") +
    "\n]`;\n"
  );
}

if (process.argv.includes("--refresh")) {
  const { fixed } = inventory();
  writeFileSync(catalogPath, render(fixed));
} else {
  void test("the defer registry covers every literal and allows no new interpolated reason", () => {
    const { fixed, interpolated } = inventory();
    const legacy = JSON.parse(readFileSync(legacyPath, "utf8")) as string[];
    assert.deepEqual(
      interpolated,
      legacy,
      "use a fixed defer reason instead of interpolating values",
    );
    assert.ok(
      readFileSync(catalogPath, "utf8") === render(fixed),
      "refresh the registry with pnpm exec node src/slice-router/record-reasons.test.ts --refresh",
    );
  });
}
