# Notes test cases

### TC-1a · P0 · A saved note is still there after the app is reopened
Feature: F1 · Type: happy
Covers: R1 (C4)
Tier: deep · Depth: kept
Run mode: phone
Preconditions: a fresh install.
Steps:
1. Tap "New note", type a title, tap "Save".
Expected: the title is in the list.
Cleanup: delete the note.
Changes: data
Baseline: the list is empty.
Fail if: the list is still empty, or shows the title twice.
Inconclusive if: the list was not empty before "Save".
Cleanup check: the list is empty again.

### TC-1b · P1 · Saving with no connection keeps the text
Feature: F1 · Type: negative
Covers: R1.f1 (C4), R1.f2
Tier: core · Depth: screen
Run mode: phone
Expected: "Couldn't save", and the text is still there.
Changes: view
Preconditions:
- The editor is open with a title typed.
- The phone has no connection.
Fail if: no "Couldn't save", or the text is gone.
Inconclusive if: the phone still had a connection.

### TC-1c · P1 · Opening a note shows its text
Feature: F1 · Type: happy
Covers: R2 (C1, C3)
Tier: core · Depth: screen
Run mode: task
Expected: the note's text shows.
Changes: none
Preconditions: a note with text is in the list.
Fail if: the note opens empty.
Inconclusive if: no note was in the list.

### TC-2a · P1 · Deleting a note asks first
Feature: F1 · Type: happy
Covers: R3 (C5)
Tier: edge · Depth: elsewhere
Run mode: manual
Why manual: needs a note deleted from a second phone.
Expected: "Delete this note?" shows first.
Changes: none
Preconditions: a note made on a second phone is in the list.
Fail if: the note is gone with no question.
Inconclusive if: the second phone's note never reached the list.

### TC-3a · P1 · Search narrows the list
Feature: F2 · Type: happy
Covers: R4 (C2)
Tier: smoke · Depth: screen
Run mode: phone
Expected: only matching titles stay in the list.
Changes: view
Preconditions: notes "e2e-a" and "e2e-b" are in the list.
Fail if: "e2e-b" stays in the list after searching "e2e-a".
Inconclusive if: either note was missing before the search.
Cleanup: clear the search.

### TC-3b · P2 · Search with no match says so
Feature: F2 · Type: negative
Covers: R4
Tier: edge · Depth: screen
Run mode: phone
Expected: "No notes match".
Changes: view
Preconditions: the list is open.
Fail if: notes are still listed.
Inconclusive if: the search box did not take the query.
