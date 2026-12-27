import { fileURLToPath } from "node:url";

import { definePlugin, defineRule, type ESTree } from "@oxlint/plugins";

import { neverNames, sourceNeverNames, type NeverNames } from "./scriptc-never-names.ts";

const message =
  "Destructure in the loop body instead (for (const [k, info] of ...) { const { a, b } = info; ... }). scriptc miscompiles this shape. See https://github.com/vercel-labs/scriptc/issues/5798";

// Names declared `: never` or typed `=> never` in src (a helper, a method, a
// parameter), found by reading the text. A call is matched by name: a bare
// identifier, a namespace member (`h.defer(...)` after `import * as h`) or a
// property declared as a member (`holder.fail(...)`). Any other member call
// (`text.split(...)`) is never matched, and a name the file declares itself as
// something that returns is never matched either.
let sourceNames: NeverNames | undefined;
const srcDir = fileURLToPath(new URL("../src", import.meta.url));

function nestedPattern(loop: ESTree.ForOfStatement): ESTree.ArrayPattern | undefined {
  if (loop.left.type !== "VariableDeclaration") return undefined;
  const pattern = loop.left.declarations[0]?.id;
  if (
    pattern?.type === "ArrayPattern" &&
    pattern.elements.some((item) => item?.type === "ObjectPattern" || item?.type === "ArrayPattern")
  )
    return pattern;
  return undefined;
}

// https://github.com/vercel-labs/scriptc/issues/5798
// Once the pinned scriptc runs the repro without crashing under both
// --optimization release and --optimization speed, delete this rule, its
// fixtures and the native repro test in one commit.
// Limits: .oxlintrc.json applies the rule to src and to the tooling entry points
// scriptc compiles (policy-native-probe, projection-parity, projection-queries);
// add a new compiled entry point there. An alias is followed only as a same-file
// `const d = <never helper>` or `const d = (...): never => ...`, not through an
// import rename.
export default definePlugin({
  meta: { name: "scriptc" },
  rules: {
    "no-loop-destructuring-with-never": defineRule({
      create(context) {
        sourceNames ??= sourceNeverNames(srcDir);
        const local = neverNames(context.sourceCode.text);
        const all = new Set([...sourceNames.all, ...local.all]);
        const members = new Set([...sourceNames.members, ...local.members]);
        const declared = new Set<string>();
        const spaces = new Set<string>();
        const calls: ESTree.CallExpression[] = [];
        const aliases: [string, ESTree.Node][] = [];
        const reported = new WeakSet<ESTree.ForOfStatement>();
        function isNever(callee: ESTree.Node): boolean {
          if (callee.type === "Identifier")
            return declared.has(callee.name) ? local.all.has(callee.name) : all.has(callee.name);
          if (callee.type !== "MemberExpression" || callee.computed) return false;
          if (callee.property.type !== "Identifier") return false;
          const { name } = callee.property;
          return callee.object.type === "Identifier" && spaces.has(callee.object.name)
            ? all.has(name)
            : members.has(name);
        }
        function report(node: ESTree.CallExpression) {
          let child: ESTree.Node = node;
          for (
            let parent: ESTree.Node | null = child.parent;
            parent !== null;
            parent = parent.parent
          ) {
            if (
              parent.type === "ForOfStatement" &&
              parent.body === child &&
              !reported.has(parent)
            ) {
              const pattern = nestedPattern(parent);
              if (pattern) {
                context.report({ node: pattern, message });
                reported.add(parent);
              }
            }
            child = parent;
          }
        }
        return {
          ImportNamespaceSpecifier(node) {
            spaces.add(node.local.name);
          },
          FunctionDeclaration(node) {
            if (node.id) declared.add(node.id.name);
          },
          VariableDeclarator(node) {
            if (node.id.type !== "Identifier") return;
            declared.add(node.id.name);
            if (node.init?.type === "Identifier" || node.init?.type === "MemberExpression")
              aliases.push([node.id.name, node.init]);
          },
          CallExpression(node) {
            calls.push(node);
          },
          "Program:exit"() {
            for (const [name, init] of aliases) if (isNever(init)) local.all.add(name);
            for (const call of calls) if (isNever(call.callee)) report(call);
          },
        };
      },
    }),
  },
});
