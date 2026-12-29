/**
 * Issue #1022: files under `app/**\/actions.ts` must export only
 * `defineMutation(...)` results, so every state-changing action runs the
 * shared pipeline (authorize → validate → idempotency → audit → outbox).
 *
 * A file that cannot yet be migrated opts out with a comment that states why:
 *
 *   // mutation-exempt: <reason>
 *
 * Type-only exports are always allowed.
 */

const EXEMPT_COMMENT = /mutation-exempt:\s*\S/;
const ACTIONS_FILE = /(^|\/)app\/(.+\/)?actions\.ts$/;

const MESSAGE =
  "actions.ts may only export defineMutation(...) results (issue #1022). " +
  "Migrate this export, or add a `// mutation-exempt: <reason>` comment.";

function isDefineMutationCall(node) {
  return (
    node !== null &&
    node !== undefined &&
    node.type === "CallExpression" &&
    node.callee.type === "Identifier" &&
    node.callee.name === "defineMutation"
  );
}

export default {
  meta: {
    type: "problem",
    docs: {
      description:
        "Server Action files must export only defineMutation results, or declare a mutation-exempt reason (issue #1022).",
    },
    schema: [],
    messages: { notMutation: MESSAGE },
  },
  create(context) {
    const filename = (context.filename ?? context.getFilename()).replace(
      /\\/g,
      "/",
    );
    if (!ACTIONS_FILE.test(filename)) return {};

    return {
      Program(program) {
        const sourceCode = context.sourceCode ?? context.getSourceCode();
        if (
          sourceCode
            .getAllComments()
            .some((comment) => EXEMPT_COMMENT.test(comment.value))
        ) {
          return;
        }

        for (const statement of program.body) {
          if (
            statement.type === "ExportNamedDeclaration" ||
            statement.type === "ExportDefaultDeclaration" ||
            statement.type === "ExportAllDeclaration"
          ) {
            checkExport(statement);
          }
        }

        function checkExport(node) {
          // Type-only exports never reach the client bundle.
          if (node.exportKind === "type") return;
          if (
            node.type === "ExportNamedDeclaration" &&
            node.declaration &&
            /^TS(TypeAlias|Interface)Declaration$/.test(node.declaration.type)
          ) {
            return;
          }

          if (node.type === "ExportNamedDeclaration" && node.declaration) {
            if (node.declaration.type === "VariableDeclaration") {
              for (const declarator of node.declaration.declarations) {
                if (!isDefineMutationCall(declarator.init)) {
                  context.report({ node: declarator, messageId: "notMutation" });
                }
              }
              return;
            }
          }

          context.report({ node, messageId: "notMutation" });
        }
      },
    };
  },
};
