import { definePlugin, defineRule, type ESTree } from "@oxlint/plugins";

const message =
  "A nested pattern in a for...of or for...in head can make the optimized scriptc binary crash or silently return a wrong number. Bind the whole element in the head and destructure it in the loop body (for (const entry of x) { const [k, { a }] = entry; ... }). See https://github.com/vercel-labs/scriptc/issues/5798";

function isPattern(node: ESTree.Node | null | undefined): boolean {
  if (node === null || node === undefined) return false;
  if (node.type === "AssignmentPattern") return isPattern(node.left);
  if (node.type === "RestElement") return isPattern(node.argument);
  return node.type === "ObjectPattern" || node.type === "ArrayPattern";
}

function hasNestedPattern(pattern: ESTree.Node): boolean {
  if (pattern.type === "ArrayPattern") return pattern.elements.some(isPattern);
  if (pattern.type !== "ObjectPattern") return false;
  return pattern.properties.some((item) =>
    item.type === "RestElement" ? isPattern(item.argument) : isPattern(item.value),
  );
}

function checkHead(context: { report(diagnostic: { node: ESTree.Node; message: string }): void }) {
  return (loop: ESTree.ForOfStatement | ESTree.ForInStatement) => {
    if (loop.left.type !== "VariableDeclaration") return;
    const pattern = loop.left.declarations[0]?.id;
    if (pattern !== undefined && hasNestedPattern(pattern))
      context.report({ node: pattern, message });
  };
}

// https://github.com/vercel-labs/scriptc/issues/5798
// scriptc miscompiles a loop over a Map whose head destructures a nested pattern
// when the body does float arithmetic on a destructured field: the optimized
// binary crashes or prints a wrong number.
// The shape is banned outright in engine/src (tests excepted: they run on Node)
// and in the natively compiled tooling entry points; add a new compiled entry
// point to the file list in .oxlintrc.json. Once the pinned scriptc runs the
// repro without crashing under both --optimization release and --optimization
// speed, delete this rule, its fixtures and the native repro test in one commit.
export default definePlugin({
  meta: { name: "scriptc" },
  rules: {
    "no-nested-loop-destructuring": defineRule({
      create(context) {
        const check = checkHead(context);
        return { ForOfStatement: check, ForInStatement: check };
      },
    }),
  },
});
