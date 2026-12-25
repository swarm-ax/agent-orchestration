import { definePlugin, defineRule, type ESTree } from "@oxlint/plugins";

const regexMessage =
  "Use pythonRegex from src/parity/regex.ts for Python-compatible regular expressions.";
const writeMessage =
  "Route state writes, renames and unlinks through the marked write helpers (which call markWrite) so the slice router write guard covers them.";
const FORBIDDEN_FS_WRITES = new Set([
  "appendFile",
  "appendFileSync",
  "rename",
  "renameSync",
  "rm",
  "rmSync",
  "unlink",
  "unlinkSync",
  "writeFile",
  "writeFileSync",
  "writeSync",
]);

export default definePlugin({
  meta: { name: "parity" },
  rules: {
    "no-raw-regex": defineRule({
      create(context) {
        function checkConstructor(node: ESTree.NewExpression | ESTree.CallExpression) {
          if (node.callee.type === "Identifier" && node.callee.name === "RegExp") {
            context.report({ node, message: regexMessage });
          }
        }
        return {
          Literal(node) {
            if ("regex" in node) context.report({ node, message: regexMessage });
          },
          NewExpression: checkConstructor,
          CallExpression: checkConstructor,
        };
      },
    }),
    "no-unguarded-write": defineRule({
      create(context) {
        return {
          CallExpression(node) {
            const { callee } = node;
            if (callee.type === "Identifier" && FORBIDDEN_FS_WRITES.has(callee.name)) {
              context.report({ node, message: writeMessage });
              return;
            }
            if (
              callee.type === "MemberExpression" &&
              !callee.computed &&
              callee.property.type === "Identifier" &&
              FORBIDDEN_FS_WRITES.has(callee.property.name) &&
              callee.object.type === "Identifier" &&
              callee.object.name === "fs"
            ) {
              context.report({ node, message: writeMessage });
            }
          },
        };
      },
    }),
  },
});
