import { definePlugin, defineRule, type ESTree } from "@oxlint/plugins";

function propertyName(node: ESTree.MemberExpression): string | null {
  if (!node.computed && node.property.type === "Identifier") return node.property.name;
  if (node.computed && node.property.type === "Literal" && typeof node.property.value === "string")
    return node.property.value;
  return null;
}

export default definePlugin({
  meta: { name: "prototype" },
  rules: {
    "compare-directly": defineRule({
      create(context) {
        return {
          MemberExpression(node) {
            if (propertyName(node) !== "getPrototypeOf") return;
            const receiver = node.object;
            const namespace =
              receiver.type === "Identifier"
                ? receiver.name
                : receiver.type === "MemberExpression" &&
                    receiver.object.type === "Identifier" &&
                    receiver.object.name === "globalThis"
                  ? propertyName(receiver)
                  : null;
            if (namespace !== "Object" && namespace !== "Reflect") return;

            const call = node.parent;
            if (call.type === "CallExpression" && call.callee === node && !call.optional) {
              const comparison = call.parent;
              if (
                comparison.type === "BinaryExpression" &&
                (comparison.operator === "===" || comparison.operator === "!==") &&
                (comparison.left === call || comparison.right === call)
              )
                return;
            }

            context.report({
              node,
              message:
                "Compare getPrototypeOf(...) directly with === or !== so scriptc can lower it as an identity check.",
            });
          },
        };
      },
    }),
  },
});
