/** Independent control. Does the SDK's own Markdown + Textarea work on both targets? */
import { type Frame, Textarea, createMarkdown, drawLines, split, text } from "tui";

export function editor() {
  let message = "**Probe**   Edit a reply below.\n\n- 日本語\n- 👩🏽‍💻";
  let value = "";
  let markdown: ReturnType<typeof createMarkdown> | undefined;
  return {
    view(frame: Frame) {
      markdown ??= createMarkdown(frame.styles, frame.theme);
      const [history, rule, compose] = split(frame.rect, "rows", [-1, 1, 4]);
      drawLines(frame, history, markdown.lines(message, history.columns));
      text(frame, 0, rule.y, "Enter sends · Ctrl+J newline", frame.theme.muted);
      Textarea.Root(
        frame,
        {
          id: "reply",
          label: "Reply",
          value,
          onValueChange: (next) => {
            value = next;
          },
          onSubmit: (body) => {
            message = body;
            value = "";
            frame.redraw();
          },
        },
        (root) => Textarea.Field(root, compose),
      );
    },
    mouse: true,
  };
}
