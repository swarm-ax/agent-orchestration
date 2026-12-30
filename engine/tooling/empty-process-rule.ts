import { definePlugin, defineRule } from "@oxlint/plugins";

type Tree = { type?: string; [key: string]: unknown };
export default definePlugin({
  meta: { name: "empty-process" },
  rules: {
    "require-test": defineRule({
      create(context) {
        const names = new Set(["test", "it", "describe", "suite"]);
        const namespaces = new Set<string>();
        return {
          ImportDeclaration(node) {
            if (node.source.value !== "node:test" && node.source.value !== "test") return;
            for (const specifier of node.specifiers) {
              if (specifier.type === "ImportNamespaceSpecifier")
                namespaces.add(specifier.local.name);
              if (specifier.type === "ImportDefaultSpecifier") names.add(specifier.local.name);
              if (
                specifier.type === "ImportSpecifier" &&
                specifier.imported.type === "Identifier" &&
                names.has(specifier.imported.name)
              )
                names.add(specifier.local.name);
            }
          },
          "Program:exit"(node) {
            const hasExports = node.body.some((entry) => entry.type.startsWith("Export"));
            const state: { found: boolean } = { found: false };
            const walk = (value: unknown): void => {
              if (value === null || typeof value !== "object") return;
              if (Array.isArray(value)) {
                for (const item of value) walk(item);
                return;
              }
              const part = value as Tree;
              if (
                [
                  "FunctionDeclaration",
                  "FunctionExpression",
                  "ArrowFunctionExpression",
                  "ClassDeclaration",
                  "ClassExpression",
                ].includes(part.type ?? "")
              )
                return;
              if (part.type === "CallExpression") {
                let callee = part.callee as Tree | undefined;
                while (callee?.type === "MemberExpression") {
                  const object = callee.object as Tree;
                  const property = callee.property as Tree;
                  if (
                    object.type === "Identifier" &&
                    namespaces.has(String(object.name)) &&
                    names.has(String(property.name))
                  )
                    state.found = true;
                  callee = object;
                }
                if (
                  !hasExports ||
                  (callee?.type === "Identifier" && names.has(String(callee.name)))
                )
                  state.found = true;
              }
              for (const [key, child] of Object.entries(part)) if (key !== "parent") walk(child);
            };
            walk(node.body);
            if (!state.found)
              context.report({
                node,
                message:
                  "Empty process test. action: rename helper to *.fixture.ts or add a test() call.",
              });
          },
        };
      },
    }),
  },
});
