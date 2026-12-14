# Rex places panes; regent only runs a Thread's TUI where it is told

regent does not model where a pane goes. `regent attach <thread> --here` runs a Thread's TUI in the terminal it is called from, and a Layout is a user command (an argv or a script) that gets the Layout request (the Thread, its Project, its Origin, its Parent and the Parent's block, who asked, and a focus hint) and starts that command in whatever Rex block it chooses: a tab, a split, a floating layer, minimized or not. Workflows are likewise not built in: they are skills and scripts that compose the `regent` and `rex` CLIs. regent keeps one built-in Layout, a new tab beside the Origin, so a Thread opens with no config.

## Considered Options

- **Built-in Layout presets (`tab`, `float`, `float-minimized`, `split`)**: rejected. Each preset copies a piece of Rex's vocabulary into regent, which then lags Rex: a new Rex capability would need a regent release before anyone could use it, and the set of presets would keep growing. Rex already describes its own capabilities (`rex api list --json`, `rex block types --json`) and its layout format, so a script reaches all of it directly.
- **ADR-0001's Layout script that must run regent's internal wrapper argv**: replaced. It made every script handle an opaque argv; `attach --here` is a public command a person can also type, so a Layout, a Rex action, and a shell use one entry point.
- **A built-in workflow layer (t3code's scripted workflows)**: rejected, as in `docs/research/t3code-vs-regent.md`. regent supplies primitives; how a reviewer is fired after a PR, or where an advisor floats, is the user's skill.

## Consequences

#782 amends this: regent also ships a built-in `float` (a floating layer over the Origin's window), and a `[layouts]` table names Layout commands, so `regent attach --layout <name>` and the TUI's Open in ▸ can pick one per attach. `float` is the one preset, kept because peek floated this way until #897 left it to the CLI; a `[layouts]` entry named `float` replaces it. ADR-0001's "regent ships default layouts" otherwise means one default; the float, split, and tab-after-Origin Layouts ship as documented examples. A Layout command that never starts `attach --here` leaves its Attach pending until the existing open timeout fails it.
