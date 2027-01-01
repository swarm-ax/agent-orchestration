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
import { dirname, join, relative, resolve } from "node:path";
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
        "local plan",
        "catalog.yaml is not pinned",
        "assets/assets.example.yaml is not pinned",
        "harness overlays",
        "plan implementer arguments",
        "tracked or phased selection",
        "final review correction policy",
        "selection requires a repository identity",
        "flag needs argparse",
        "reviewer selection: cannot read /private/path",
        "unexpected /private/path",
        "capacity cooldowns: stage not approved",
        `prod-check ${argv[3] ?? ""} path needs Python`,
        `follow-ups: ${argv[3] ?? ""}`,
        "the ledger changed meanwhile",
        "tail changed",
        "the reviews lock stayed busy",
        "the ledger lacks a final newline",
        "ledger moved",
        "retro lock",
        `ledger moved: ${argv[3] ?? ""}`,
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
          "local plan",
          "catalog.yaml is not pinned",
          "assets/assets.example.yaml is not pinned",
          "harness overlays",
          "plan implementer arguments",
          "tracked or phased selection",
          "final review correction policy",
          "selection requires a repository identity",
          "flag needs argparse",
          "catalog-unreadable",
          "other",
          "stage not approved",
          "other",
          "other",
          "the ledger changed meanwhile",
          "tail changed",
          "the reviews lock stayed busy",
          "the ledger lacks a final newline",
          "ledger moved",
          "retro lock",
          "other",
        ],
      );
      assert.ok(!JSON.stringify(rows).includes("private"), "a value reached the record");
      for (const row of rows) assert.deepEqual(row.flags, ["--executed-model", "--ref"]);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

if (!process.argv.includes("--refresh")) {
  const cases = [
    ["wrapper around a subclass", ["the host changed meanwhile"]],
    [
      "renderer exception converted to a defer result",
      ["unhashable followup key field", "inline comment on non-mapping followup entry"],
    ],
    ["wrapper forwarding its second argument", ["realpath of a missing directory"]],
  ] as const;
  for (const [shape, expected] of cases)
    void test(`registers a ${shape}`, async () => {
      const { STATIC_REASON_LINES } = await import("./record-reason-catalog.ts");
      const registered = new Set(
        STATIC_REASON_LINES.split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as string),
      );
      assert.deepEqual(
        expected.filter((reason) => !registered.has(reason)),
        [],
      );
    });
}

type Ast = { type: string; start: number; end: number; [key: string]: unknown };
type Parse = (file: string, source: string) => { program: Ast };

const engine = join(import.meta.dirname, "../..");
const catalogPath = join(import.meta.dirname, "record-reason-catalog.ts");
// Existing dynamic diagnostics still reach the command as before. Only fixed messages are registered.
const legacyPath = join(import.meta.dirname, "record-dynamic-reasons.test.json");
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

function resultReason(node: Ast): Ast | undefined {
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

const identifier = (node: unknown): string | undefined =>
  ast(node) && node.type === "Identifier" && typeof node.name === "string" ? node.name : undefined;

type Helper = { parameters: Ast[]; body: Ast; slots: Set<number> };
type Module = {
  file: string;
  source: string;
  program: Ast;
  helpers: Map<string, Helper>;
  classes: Map<string, { parent: unknown; caught: boolean }>;
  imports: Map<string, Binding>;
  namespaces: Map<string, string>;
  exportBindings: Map<string, Binding>;
  stars: string[];
  catches: Ast[];
  sites: Ast[];
  catchesError: boolean;
};

type Binding = { file: string; name: string };

function link(from: string, source: unknown): string | undefined {
  const target = literal(source);
  return target?.startsWith(".") === true
    ? relative(engine, resolve(engine, dirname(from), target))
    : undefined;
}

function importBindings(module: Module, node: Ast, file: string): void {
  for (const item of nodes(node.specifiers)) {
    const local = identifier(item.local);
    if (local === undefined) continue;
    const name = identifier(item.imported) ?? literal(item.imported);
    if (name !== undefined) module.imports.set(local, { file, name });
    if (item.type === "ImportNamespaceSpecifier") module.namespaces.set(local, file);
  }
}

function bindings(module: Module, node: Ast): void {
  const file = link(module.file, node.source);
  if (node.type === "ImportDeclaration" && file !== undefined) importBindings(module, node, file);
  if (node.type === "ExportAllDeclaration" && file !== undefined) module.stars.push(file);
  if (node.type !== "ExportNamedDeclaration") return;
  for (const item of nodes(node.specifiers)) {
    const name = identifier(item.local) ?? literal(item.local);
    const exported = identifier(item.exported) ?? literal(item.exported);
    if (name !== undefined && exported !== undefined)
      module.exportBindings.set(exported, { file: file ?? module.file, name });
  }
  if (!ast(node.declaration)) return;
  const declarations =
    node.declaration.type === "VariableDeclaration"
      ? nodes(node.declaration.declarations)
      : [node.declaration];
  for (const declaration of declarations) {
    const name = identifier(declaration.id);
    if (name !== undefined) module.exportBindings.set(name, { file: module.file, name });
  }
}

function addHelper(module: Module, name: string | undefined, node: unknown): void {
  if (
    name === undefined ||
    !ast(node) ||
    !ast(node.body) ||
    !["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(node.type)
  )
    return;
  module.helpers.set(name, { parameters: nodes(node.params), body: node.body, slots: new Set() });
}

function indexModule(file: string, source: string, program: Ast): Module {
  const module: Module = {
    file,
    source,
    program,
    helpers: new Map(),
    classes: new Map(),
    imports: new Map(),
    namespaces: new Map(),
    exportBindings: new Map(),
    stars: [],
    catches: [],
    sites: [],
    catchesError: false,
  };
  visit(program, (node) => {
    if (node.type === "FunctionDeclaration") addHelper(module, identifier(node.id), node);
    if (node.type === "VariableDeclarator") addHelper(module, identifier(node.id), node.init);
    const name = identifier(node.id);
    if (node.type === "ClassDeclaration" && name !== undefined)
      module.classes.set(name, { parent: node.superClass, caught: false });
    if (node.type === "CatchClause") module.catches.push(node);
    if (["CallExpression", "NewExpression", "ObjectExpression"].includes(node.type))
      module.sites.push(node);
    bindings(module, node);
  });
  return module;
}

function resolveExport(
  modules: Map<string, Module>,
  ref: Binding,
  seen = new Set<string>(),
): Binding | undefined {
  const key = ref.file + ":" + ref.name;
  if (seen.has(key)) return undefined;
  seen.add(key);
  const module = modules.get(ref.file);
  if (module === undefined) return undefined;
  const next = module.exportBindings.get(ref.name);
  if (next !== undefined) {
    if (next.file !== ref.file) return resolveExport(modules, next, seen);
    const imported = module.imports.get(next.name);
    return imported === undefined ? next : resolveExport(modules, imported, seen);
  }
  for (const file of module.stars) {
    const found = resolveExport(modules, { file, name: ref.name }, seen);
    if (found !== undefined) return found;
  }
  return undefined;
}

function owner(modules: Map<string, Module>, module: Module, value: unknown): Binding | undefined {
  if (ast(value) && value.type === "MemberExpression" && value.computed === false) {
    const namespace = identifier(value.object);
    const name = identifier(value.property);
    const file = namespace === undefined ? undefined : module.namespaces.get(namespace);
    return file === undefined || name === undefined
      ? undefined
      : resolveExport(modules, { file, name });
  }
  const name = identifier(value);
  if (name === undefined) return undefined;
  const imported = module.imports.get(name);
  return imported === undefined ? { file: module.file, name } : resolveExport(modules, imported);
}

function exceptionIsDefer(modules: Map<string, Module>, module: Module, value: unknown): boolean {
  if (module.catchesError && identifier(value) === "Error") return true;
  const ref = owner(modules, module, value);
  return ref !== undefined && modules.get(ref.file)?.classes.get(ref.name)?.caught === true;
}

function sinks(modules: Map<string, Module>, module: Module, node: Ast): Ast[] {
  if (node.type === "NewExpression" && exceptionIsDefer(modules, module, node.callee))
    return nodes(node.arguments).slice(0, 1);
  if (node.type === "CallExpression") {
    const ref = owner(modules, module, node.callee);
    const helper = ref === undefined ? undefined : modules.get(ref.file)?.helpers.get(ref.name);
    const args = nodes(node.arguments);
    return [...(helper?.slots ?? [])].flatMap((slot) => args.slice(slot, slot + 1));
  }
  const direct = resultReason(node);
  return direct === undefined ? [] : [direct];
}

function catches(modules: Map<string, Module>, module: Module, handler: Ast): boolean {
  const parameter = identifier(handler.param);
  if (parameter === undefined || !ast(handler.body)) return false;
  const isMessage = (node: Ast) =>
    node.type === "MemberExpression" &&
    identifier(node.object) === parameter &&
    identifier(node.property) === "message";
  const names = new Map<string, Ast>();
  visit(handler.body, (node) => {
    if (node.type !== "VariableDeclarator" || !ast(node.init)) return;
    const name = identifier(node.id);
    if (name !== undefined && arms(node.init).some(isMessage)) names.set(name, node.init);
  });
  const forwards = (reason: Ast) => {
    const name = identifier(reason);
    return isMessage(reason) || (name !== undefined && names.has(name));
  };
  const classes: Ast[] = [];
  const recordClass = (condition: unknown) => {
    if (
      ast(condition) &&
      condition.type === "BinaryExpression" &&
      condition.operator === "instanceof" &&
      identifier(condition.left) === parameter &&
      ast(condition.right)
    )
      classes.push(condition.right);
  };
  visit(handler.body, (node) => {
    if (node.type === "IfStatement" && ast(node.consequent)) {
      visit(node.consequent, (branch) => {
        if (sinks(modules, module, branch).some(forwards)) recordClass(node.test);
      });
    }
    for (const reason of sinks(modules, module, node)) {
      // A catch can assign the conditional message to a local before returning it.
      const name = identifier(reason);
      const why = (name === undefined ? undefined : names.get(name)) ?? reason;
      if (why.type === "ConditionalExpression" && ast(why.consequent) && forwards(why.consequent))
        recordClass(why.test);
    }
  });
  let changed = false;
  for (const value of classes) {
    if (identifier(value) === "Error" && !module.catchesError) {
      module.catchesError = true;
      changed = true;
    }
    const ref = owner(modules, module, value);
    const exception = ref === undefined ? undefined : modules.get(ref.file)?.classes.get(ref.name);
    if (exception !== undefined && !exception.caught) {
      exception.caught = true;
      changed = true;
    }
  }
  return changed;
}

// Propagate reason slots from result objects and caught exception messages through wrappers.
function inferHelpers(modules: Map<string, Module>): void {
  let changed = true;
  while (changed) {
    changed = false;
    for (const module of modules.values()) {
      for (const handler of module.catches) if (catches(modules, module, handler)) changed = true;
      for (const exception of module.classes.values()) {
        if (
          !exception.caught &&
          identifier(exception.parent) !== "Error" &&
          exceptionIsDefer(modules, module, exception.parent)
        ) {
          exception.caught = true;
          changed = true;
        }
      }
      for (const helper of module.helpers.values())
        visit(helper.body, (node) => {
          for (const why of sinks(modules, module, node))
            visit(why, (part) => {
              const name = identifier(part);
              if (name === undefined) return;
              const slot = helper.parameters.findIndex((param) => identifier(param) === name);
              if (slot < 0 || helper.slots.has(slot)) return;
              helper.slots.add(slot);
              changed = true;
            });
        });
    }
  }
}

function parser(): Parse {
  const knip = realpathSync(join(engine, "node_modules/knip/package.json"));
  return (createRequire(knip)("oxc-parser") as { parseSync: Parse }).parseSync;
}

if (!process.argv.includes("--refresh")) {
  void test("finds a newly named wrapper through an import and its defer result", () => {
    const parse = parser();
    const sources = {
      "src/stop.ts": `
        class Retry extends Error {}
        export class Conflict extends Retry {}
        export function convert() {
          try { launch(); }
          catch (error) {
            if (error instanceof Retry) return { kind: "defer", reason: error.message };
            throw error;
          }
        }`,
      "src/task.ts": `
        import * as signals from "./stop.ts";
        function restart(run, message) {
          try { return run(); } catch { throw new signals.Conflict(message); }
        }
        restart(work, "a static message");
        restart(work, \`value \${input}\`);`,
    };
    const modules = new Map(
      Object.entries(sources).map(([file, source]) => [
        file,
        indexModule(file, source, parse(file, source).program),
      ]),
    );
    inferHelpers(modules);
    const task = modules.get("src/task.ts");
    assert.ok(task !== undefined);
    assert.deepEqual(
      task.sites
        .flatMap((site) => sinks(modules, task, site))
        .filter((node) => node.type !== "Identifier")
        .map((node) => [node.type, literal(node)]),
      [
        ["Literal", "a static message"],
        ["TemplateLiteral", undefined],
      ],
    );
  });
}

function inventory() {
  const parseSync = parser();
  // The pin check interpolates only these two fixed skill file names.
  const fixed = new Set<string>([
    "catalog.yaml is not pinned",
    "assets/assets.example.yaml is not pinned",
    // Write conflicts and lock refusals that reach the record through a variable or a plain Error.
    "ledger moved",
    "retro lock",
    "tail changed",
    "the ledger changed meanwhile",
    "the ledger lacks a final newline",
    "the reviews lock stayed busy",
  ]);
  const interpolated = new Set<string>();
  const files = globSync("src/**/*.ts", { cwd: engine }).filter(
    (file) => !file.endsWith(".test.ts"),
  );
  const modules = new Map(
    files.map((file) => {
      const source = readFileSync(join(engine, file), "utf8");
      return [file, indexModule(file, source, parseSync(file, source).program)];
    }),
  );
  inferHelpers(modules);
  for (const module of modules.values()) {
    const declared = constants(module.program);
    for (const site of module.sites)
      for (const first of sinks(modules, module, site))
        for (const value of arms(first)) {
          const name = identifier(value);
          const text = name === undefined ? literal(value) : declared.get(name);
          if (text !== undefined) fixed.add(text);
          else if (
            value.type === "TemplateLiteral" ||
            (value.type === "BinaryExpression" && value.operator === "+")
          )
            interpolated.add(module.file + " " + module.source.slice(value.start, value.end));
        }
  }
  return { fixed: [...fixed].sort(), interpolated: [...interpolated].sort() };
}

function render(reasons: readonly string[]): string {
  const lines = reasons.map((text) =>
    JSON.stringify(text).replaceAll("`", "\\u0060").replaceAll("$", "\\u0024"),
  );
  return (
    "// Generated by record-reasons.test.ts --refresh. Do not edit.\n" +
    "export const STATIC_REASON_LINES = String.raw`\n" +
    lines.join("\n") +
    "\n`;\n"
  );
}

if (process.argv.includes("--refresh")) {
  const { fixed } = inventory();
  writeFileSync(catalogPath, render(fixed));
} else {
  void test("renders one JSON literal per line and round-trips reasons", async () => {
    const reasons = [...inventory().fixed, 'quote " slash \\ interpolation ${value} backtick `'];
    const output = render(reasons);
    const body = output.slice(
      output.indexOf("String.raw`") + "String.raw`".length,
      output.lastIndexOf("`"),
    );
    const lines = body.split("\n").filter((line) => line !== "");
    assert.equal(lines.length, reasons.length);
    assert.deepEqual(new Set(lines.map((line) => JSON.parse(line) as string)), new Set(reasons));
    const module = (await import(`data:text/javascript,${encodeURIComponent(output)}`)) as {
      STATIC_REASON_LINES: string;
    };
    assert.deepEqual(
      new Set(
        JSON.parse(
          "[" +
            module.STATIC_REASON_LINES.split("\n")
              .filter((line: string) => line !== "")
              .join(",") +
            "]",
        ) as string[],
      ),
      new Set(reasons),
    );
  });
  // A warning, not a hold: the runtime records an unregistered reason as "other", so nothing leaks,
  // and an exact-match hold fails whenever two pull requests add reasons side by side.
  void test("warns when the defer registry is stale or a reason is newly interpolated", (t) => {
    const { fixed, interpolated } = inventory();
    const legacy = new Set(JSON.parse(readFileSync(legacyPath, "utf8")) as string[]);
    for (const site of interpolated.filter((item) => !legacy.has(item)))
      t.diagnostic(
        `warning: interpolated defer reason records as "other"; in engine/ replace it with a plain string literal at: ${site}`,
      );
    const catalog = readFileSync(catalogPath, "utf8");
    if (catalog !== render(fixed)) {
      const listed = new Set(
        JSON.parse(
          "[" +
            catalog
              .slice(catalog.indexOf("`") + 1, catalog.lastIndexOf("`"))
              .split("\n")
              .filter((line) => line !== "")
              .join(",") +
            "]",
        ) as string[],
      );
      const missing = fixed.filter((reason) => !listed.has(reason));
      t.diagnostic(
        `warning: engine/src/slice-router/record-reason-catalog.ts is stale (unregistered: ${missing.join(" | ") || "none"}); in engine/ run: pnpm exec node src/slice-router/record-reasons.test.ts --refresh`,
      );
    }
  });
}
