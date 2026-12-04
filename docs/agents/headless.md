# Asking the human from a headless Thread

How a skill step that asks the user, or waits for their answer, runs in a Regent Thread with nobody at its terminal.

1. **Act on what the source already answers.** When your Request or the doc you were given already gives the answer (the seams, the recipient, "move #42 to ready-for-agent"), act on it and skip the question.
2. **Ask once, with `regent_ask`.** Put the whole question in one call: a grilling round, a breakdown to approve, a choice between candidates. Give the context needed to answer it without your conversation, such as a file path or a one-line summary of each option.
3. **Say whose answer it is.** `regent_ask` reaches your parent Thread, or the human if you have none. When the answer is the human's (their decisions, their approval, what they need back), open the question by saying so, so a parent passes it on instead of answering.
4. **End your turn.** Finish what doesn't wait on the answer, then end your turn. An open question means you have not replied yet, and the answer wakes you to carry on from the step that asked.
