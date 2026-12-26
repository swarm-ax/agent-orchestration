import { definePlugin, defineRule, type ESTree } from "@oxlint/plugins";

// Oxlint's JS plugin API exposes no type information. These engine helpers are
// explicitly declared to return never.
const neverHelpers = [
  "conflictDefer",
  "defer",
  "deferKeepingReason",
  "deferNow",
  "fail",
  "finish",
  "refuse",
  "rejectUnknown",
  "removedFromQueue",
  "usageError",
];

const message =
  "Destructure in the loop body instead (for (const [k, info] of ...) { const { a, b } = info; ... }). scriptc miscompiles this shape. See https://github.com/vercel-labs/scriptc/issues/5798";

function nestedPattern(loop: ESTree.ForOfStatement): ESTree.ArrayPattern | undefined {
  if (loop.left.type !== "VariableDeclaration") return undefined;
  const pattern = loop.left.declarations[0]?.id;
  if (
    pattern?.type === "ArrayPattern" &&
    pattern.elements.some((item) => item?.type === "ObjectPattern")
  )
    return pattern;
  return undefined;
}

// https://github.com/vercel-labs/scriptc/issues/5798
// Once the pinned scriptc runs the repro without crashing under both
// --optimization release and --optimization speed, delete this rule, its
// fixtures and the native repro test in one commit.
export default definePlugin({
  meta: { name: "scriptc" },
  rules: {
    "no-loop-destructuring-with-never": defineRule({
      create(context) {
        const reported = new WeakSet<ESTree.ForOfStatement>();
        return {
          CallExpression(node) {
            const { callee } = node;
            if (callee.type !== "Identifier" || !neverHelpers.includes(callee.name)) return;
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
          },
        };
      },
    }),
  },
});
