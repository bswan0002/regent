---
name: improve-codebase-architecture
description: "Survey the codebase for shallow modules and scattered decisions, and propose the refactors worth doing. Use when asked to improve, simplify or review the architecture rather than one change."
---

Load `codebase-design` for the words and rules. Name things as docs/glossary.md does.

1. **Pick where to look.** Take the area that the user names. Otherwise start where change concentrates, as a deeper module pays there first:

   ```sh
   git log --since="3 months ago" --name-only --format= | sort | uniq -c | sort -rn | head -30
   ```

2. **Look for friction** by following real behaviours from end to end:
   - One concept takes many files to understand.
   - One decision is made in several places.
   - A module is a pass-through by the deletion test.
   - Callers know the order or the errors of something that should hide them.
   - Bugs live between functions that are each tested alone, or nothing can reach the behaviour in a test.

3. **Propose, best first.** For each candidate: the files, the friction with one real example, what moves behind which interface, which tests go away, and how sure you are (strong, worth exploring, speculative). Show the calls before and after as a small sketch when it says more than prose. End with the one that you would do first. Finding nothing worth doing is a good answer.

4. **Stop.** If you were asked only for a survey, that is your answer. Otherwise ask which one to explore, and settle it with `grilling`. Build it only when the user says so. If the reason against a candidate would surprise the next reader, put it in docs/design.md or beside the code.
