import { definePlugin, defineRule } from "@oxlint/plugins";

export default definePlugin({
  meta: { name: "empty-process" },
  rules: {
    "require-test": defineRule({
      create(context) {
        const names = new Set(["test", "it"]);
        const namespaces = new Set<string>();
        let found = false;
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
                ["test", "it"].includes(specifier.imported.name)
              )
                names.add(specifier.local.name);
            }
          },
          CallExpression(node) {
            let callee = node.callee;
            while (callee.type === "MemberExpression") {
              if (
                callee.object.type === "Identifier" &&
                namespaces.has(callee.object.name) &&
                callee.property.type === "Identifier" &&
                ["test", "it"].includes(callee.property.name)
              ) {
                found = true;
              }
              callee = callee.object;
            }
            if (callee.type === "Identifier" && names.has(callee.name)) found = true;
          },
          "Program:exit"(node) {
            if (!found)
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
