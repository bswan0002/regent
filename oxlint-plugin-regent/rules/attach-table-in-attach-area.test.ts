import { ruleTester } from "../test/ruleTester.ts";
import rule from "./attach-table-in-attach-area.ts";

const SQL = /^This SQL names the attach table outside src\/attach\./;
const ROW = /^The attach row is the attach area's own \(#610\)\./;

ruleTester.run("attach-table-in-attach-area", rule, {
  valid: [
    {
      name: "allows the Daemon's status count, which asks only whether any attach exists",
      code: `
      const activity = sql\`
        SELECT
          (SELECT COUNT(*) FROM turns WHERE status = 'open') AS turns,
          (SELECT COUNT(*) FROM attachments) AS attached
      \`;
    `,
    },
    {
      name: "allows a check whether one Thread has an attach",
      code: `
      const any = sql\`SELECT 1 FROM attachments WHERE thread_id = \${threadId} LIMIT 1\`;
      const busy = sql\`
        SELECT thread_id FROM threads t
        WHERE EXISTS (SELECT 1 FROM attachments a WHERE a.thread_id = t.thread_id)
      \`;
      const counted = "SELECT COUNT(*) FROM attachments WHERE thread_id = ?";
      const joined = sql\`
        SELECT t.name FROM threads t
        WHERE (SELECT COUNT(*) FROM attachments WHERE thread_id = t.thread_id) = 0
      \`;
    `,
    },
    {
      name: "allows the phase module's loader and questions",
      code: `
      import * as Phase from "../attach/phase.ts";

      const phases = Phase.make(sql);
      const blockOf = (s) => (Phase.takenFromHeadless(s) ? Phase.facts(s).block : null);
    `,
    },
    {
      name: "allows prose and other tables",
      code: `
      const note = "Attachments are listed below.";
      const rows = sql\`SELECT * FROM attachment_notes WHERE thread_id = \${threadId}\`;
    `,
    },
  ],
  invalid: [
    {
      name: "reports a loader that reads the row",
      code: `
      const anyAttachment = (threadId) =>
        sql\`SELECT * FROM attachments WHERE thread_id = \${threadId}\`;
    `,
      errors: [{ message: SQL }],
    },
    {
      name: "reports a phase rule restated in a query",
      code: `
      const attachment = sql\`
        SELECT * FROM attachments
        WHERE thread_id = \${threadId} AND shared = 0 AND awaiting_session = 0
      \`;
      const stuck = sql\`
        SELECT d.delivery_id FROM deliveries d
        JOIN attachments a ON a.thread_id = d.thread_id AND a.status = 'running'
      \`;
    `,
      errors: [{ message: SQL }, { message: SQL }],
    },
    {
      name: "reports an existence check that reads a column",
      code: `
      const running = sql\`SELECT COUNT(*) FROM attachments WHERE status = 'running'\`;
      const shared = sql\`SELECT 1 FROM attachments WHERE thread_id = \${id} AND shared = 1\`;
      const column = sql\`SELECT COUNT(*) FROM attachments WHERE thread_id = status\`;
    `,
      errors: [{ message: SQL }, { message: SQL }, { message: SQL }],
    },
    {
      name: "reports a write, and SQL in a plain string or in lowercase",
      code: `
      const end = sql\`DELETE FROM attachments WHERE thread_id = \${threadId}\`;
      const close = "update attachments set closing_by = 'human'";
    `,
      errors: [{ message: SQL }, { message: SQL }],
    },
    {
      name: "reports the table quoted, or under its schema's name",
      code: `
      const quoted = sql\`SELECT status FROM "attachments" WHERE thread_id = \${id}\`;
      const schema = sql\`SELECT status FROM main.attachments\`;
      const both = sql\`SELECT 1 FROM "main"."attachments" a JOIN leases l USING (thread_id)\`;
    `,
      errors: [{ message: SQL }, { message: SQL }, { message: SQL }],
    },
    {
      name: "reports the snapshot's row read, destructured, or named by its type",
      code: `
      const block = snapshot.attachRow.block;
      const { attachRow } = snapshot;
      type Row = Phase.AttachSnapshot["attachRow"];
    `,
      errors: [{ message: ROW }, { message: ROW }, { message: ROW }],
    },
    {
      name: "reports the row's type, imported or named through the namespace",
      code: `
      import type { AttachmentRow } from "../attach/phase.ts";
      import * as Phase from "../attach/phase.ts";

      const detach = (row: AttachmentRow) => row.attach_id;
      const view = (row: Phase.AttachmentRow) => row.block;
    `,
      errors: [{ message: ROW }, { message: ROW }, { message: ROW }],
    },
    {
      name: "reports the row's type exported again",
      code: `
      export type { AttachmentRow } from "../attach/phase.ts";
    `,
      errors: [{ message: ROW }],
    },
  ],
});
