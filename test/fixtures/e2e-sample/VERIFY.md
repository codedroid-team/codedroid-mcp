# Verifier verdicts

Written by `e2e verdicts`. Do not edit by hand.

| Item | Attempt | Verdict | By | Text | Date | Reason |
| --- | --- | --- | --- | --- | --- | --- |
| TC-1a | 1 | approved | independent | ca6abb52a55cdeeb | 2026-11-14 | R1: an app that saves the note but drops it after a restart is rejected by the title check on the reopened list. |
| TC-1b | 1 | repair | independent | 8bb141760e4db47e | 2026-11-14 | R1.f1: an app that shows no error and discards the text passes: Expected is missing. |
| TC-1b | 2 | approved | same | 8bb141760e4db47e | 2026-11-15 | R1.f1, R1.f2: the new Expected checks the error and the kept text, so a silent discard fails. |
| TC-1c | 1 | repair | independent | 05d2a842201b0f09 | 2026-11-14 | R2: an app that opens an empty note passes; Expected only checks the screen title. |
| TC-2a | 1 | question | independent | 3a32dff2826f3f2e | 2026-11-14 | Is a confirmation dialog on delete required, or is undo enough? Only the user can say. |
| TC-3a | 1 | repair | independent | 445a561026171870 | 2026-11-14 | R4: a search that ignores the query passes; Steps never type a query. |
| TC-3a | 2 | repair | same | 445a561026171870 | 2026-11-15 | R4: the query is typed now but Expected still accepts the full list. |
| TC-3a | 3 | repair | independent | 445a561026171870 | 2026-11-16 | R4: Expected names no title that must be absent, so an unfiltered list passes. |
