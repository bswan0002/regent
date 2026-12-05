import { defineRule, type ESTree } from "@oxlint/plugins";

/**
 * SQL that names the attach table: read from it, join it, or write to it, quoted or under its
 * schema's name too.
 */
const NAMES_TABLE =
  /\b(?:FROM|JOIN|INTO|UPDATE|TABLE)\s+(?:["`[]?\w+["`\]]?\.)?["`[]?attachments\b/iu;

/**
 * A query that only asks whether an attach exists, for every Thread or for one: it reads no
 * column but the Thread's id, so it restates no phase rule. The Daemon's status count is one. The
 * id is a bound value or another table's `thread_id`, and nothing follows but the end of the query
 * or of its subquery.
 */
const EXISTENCE_CHECK =
  /SELECT\s+(?:COUNT\(\s*\*\s*\)|1)\s+FROM\s+attachments(?:\s+(?:AS\s+)?(?!WHERE\b|LIMIT\b)\w+)?(?:\s+WHERE\s+(?:\w+\.)?thread_id\s*=\s*(?:\?|\w+\.thread_id))?(?:\s+LIMIT\s+1)?(?=\s*(?:\)|;|$))/giu;

/**
 * The row's names: its type, and the snapshot's field that holds it. An indexed access type names
 * the field as a string (`AttachSnapshot["attachRow"]`).
 */
const ROW_NAMES: ReadonlySet<string> = new Set(["AttachmentRow", "attachRow"]);

const SQL =
  "This SQL names the attach table outside src/attach. Ask the phase module (`src/attach/phase.ts`) for a snapshot, and its questions and `facts` for what you need; only a query that asks whether any attach exists may read the table here.";
const ROW =
  "The attach row is the attach area's own (#610). Outside src/attach, hold an `AttachSnapshot` and read its questions and `Phase.facts`, not its row.";

/** Whether the text names the attach table for more than an existence check. */
const readsAttachTable = (text: string) => NAMES_TABLE.test(text.replace(EXISTENCE_CHECK, ""));

// regent's own (#610, spec #604). Like `sender-through-verbs`, it keeps raw access inside one
// boundary, which the lint config draws: it runs on src/ outside src/attach and the migrations,
// which declare the table. Without types it knows SQL by the text of a string or template, which
// catches a query whatever its tag, and the row by its type's and field's names.
export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "The attach row is the attach area's own: refuse SQL on the attach table, and the row's type, outside it.",
    },
  },
  createOnce(context) {
    /** Where a report already is: an import's imported and local names share one span. */
    const reported = new Set<number>();
    const reportRow = (node: ESTree.Node) => {
      if (reported.has(node.start)) return;
      reported.add(node.start);
      context.report({ node, message: ROW });
    };
    return {
      before: () => {
        reported.clear();
      },
      TemplateLiteral(node) {
        const text = node.quasis.map((quasi) => quasi.value.cooked ?? quasi.value.raw).join("?");
        if (readsAttachTable(text)) context.report({ node, message: SQL });
      },
      Literal(node) {
        if (typeof node.value !== "string") return;
        if (ROW_NAMES.has(node.value)) reportRow(node);
        else if (readsAttachTable(node.value)) context.report({ node, message: SQL });
      },
      Identifier(node) {
        if (ROW_NAMES.has(node.name)) reportRow(node);
      },
    };
  },
});
