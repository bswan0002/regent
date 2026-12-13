# Inside Regent Chat

These captures show the [production TUI at f0ac1ecd](https://github.com/bswan0002/regent/commit/f0ac1ecd058f742376e4498ee1925e5214125893). The [demo](../../demo/README.md) uses synthetic local data and a temporary Daemon. We replay PTY output in xterm and render its cells in a fixed palette. Your font and colors may differ.

## In the Fleet pane

| Select atlas in Fleet                      | Press Enter                                      | Paste a multiline reply                       |
| ------------------------------------------ | ------------------------------------------------ | --------------------------------------------- |
| ![Fleet with atlas selected](00-start.png) | ![Recorded and native conversation](01-open.png) | ![Draft with Tokyo in Japanese](03-paste.png) |

[Move the caret](04-left.png) and [page into earlier replies](06-scroll.png). [Widen the pane](07-resize.png) to compare the same first sentence and the draft. Ctrl+L follows the latest answer.

![Streaming at 114 columns while composing the next reply](10-stream.png)

| Narrow again while the answer streams                  | When the answer finishes                              |
| ------------------------------------------------------ | ----------------------------------------------------- |
| ![Compact tool and reply, draft intact](12-resize.png) | ![Finished Markdown with a code block](13-settle.png) |

[Escape](14-back.png) returns to the same selection. [Enter again](15-reopen.png) restores the draft.

## Select and copy

| Wrapped code at 36 columns                                                             | Selected text sent to the terminal via Ctrl+G                       |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| ![Selecting a two-line code sample that wraps to three rows](sidebar-04-selection.png) | `const key = label.normalize("NFKC");`<br>`return index.find(key);` |

The [decoded OSC 52 request](../sidebar.json) has two source lines and a final newline. Whether your terminal permits clipboard writes depends on local settings. Ctrl+T releases the mouse for the terminal’s own selection.

## Read without losing your place

| Partway through history                                  | Open the keys with Ctrl+O                          | Close the keys with Ctrl+O                              |
| -------------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------- |
| ![Draft on a scrolled transcript](sidebar-10-before.png) | ![Start of the Chat key list](sidebar-11-keys.png) | ![Identical transcript and draft](sidebar-13-after.png) |

The [longer reading check](../deepread.json) holds a draft through tool completion, reflow and 112 Page Ups.

## Open the Inbox

| Choose a call                             | Inspect the request                        | Confirm the scope                                |
| ----------------------------------------- | ------------------------------------------ | ------------------------------------------------ |
| ![Three items in the Inbox](17-inbox.png) | ![Review a Write request](18-approval.png) | ![Confirm allowing this one call](19-choice.png) |

This [successful decision](20-answer.png) was delivered to a fake Driver. In the next run we cancel the session choice, select a single approval, then withdraw the request before pressing Enter. The Driver receives no approval.

| 28 columns                                                             | Page Up for the start                                 | Y, then n to cancel                                      | Withdrawn call                                                  |
| ---------------------------------------------------------------------- | ----------------------------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------- |
| ![All three options fit and Page Up is visible](sidebar-17-review.png) | ![Review directory and title](sidebar-20-earlier.png) | ![Session scope with cancel hint](sidebar-18-choose.png) | ![Closed call with no decision controls](sidebar-23-closed.png) |

## Answer a Question

| Question from brief                                      | The linked answer                                        | Returning to a separate Message draft                         |
| -------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------- |
| ![Question in a 34-column pane](sidebar-27-question.png) | ![Answer acknowledged with the Question](24-respond.png) | ![The unsent Message stays separate](sidebar-32-answered.png) |

[Read the last Message](26-message.png), then [return to the empty Inbox](27-inbox-done.png). The missing native history warnings in these examples are intentional. Only atlas has a local native transcript in the demo.

[Timing and reproduction](../README.md) · [Scratch Rex captures](../rex) · [Run the comparison apps](../../README.md)
