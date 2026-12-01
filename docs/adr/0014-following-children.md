# A Role can make a Child follow its Parent's Mode

A Role's `attach = "with-parent"` makes its Children Following: a Child opens Attached, through its own Layout with its Parent's block as Origin and without taking focus, when it is created or its Parent Attaches while it serves a Request; it Detaches when its Parent Detaches or once its Request has ended and it is idle. It stops following as soon as Ben Attaches it or types in it, and regent never closes a TUI that is Ben's. This deviates from t3code, which never opens a subagent by itself (every `openSideThread` comes from a click). regent deviates because its Children run in other Harnesses' native TUIs, so watching a reviewer at work means a real pane, and the pane only appears where Ben is already looking: a Headless Parent's Children stay Headless.

## Considered Options

- **Only Ben opens Children (t3code)**: rejected for regent's reviewer workflow, where the point is a reviewer visible, minimized, beside the implementor Ben is working with.
- **Agents open Children themselves with `regent attach`**: kept, but narrow (an agent may Attach only its own descendants, and only while it is itself Attached). It cannot express "Detach when the Parent Detaches", which needs the Daemon.
- **A boolean `follow_parent`**: rejected for an enum, so further opening policies need no new field.

## Consequences

A Following Child Attached in a minimized float can wait on a permission prompt Ben cannot see. regent relies on the Harness TUIs' own Rex Program Status (OSC 7501), which all three emit, rather than a regent hook.
