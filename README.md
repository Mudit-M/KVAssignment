# Kid's Quest Studio
Created from gas-tools extension

## One-time setup (Apps Script editor)
These helpers only run when the project owner runs them from the Apps Script editor. They refuse calls from the web app, and the first run may ask you to authorize your email address.

1. Run `setParentPin('at-least-6-characters')`. The app has no default PIN and locks owner actions for 15 minutes after 20 failed PIN checks.
2. Deploy: **Deploy > Manage deployments > Edit**, set **Who has access: Anyone**, then deploy. Editing `appsscript.json` alone does not change an existing deployment. Guest and quest links use the published `/exec` URL.
3. Run `showAdminLink()` and open the logged owner link on the published `/exec` URL once.
4. Optional, for dollar estimates on the guest dashboard: run `setGuestModelRates({"model-id": {input: <USD per 1M tokens>, output: <USD per 1M tokens>}})` with current provider prices.
5. Optional, keeps Script Properties from filling up: run `cleanupScriptProperties(true)` for a dry run, then `setupWeeklyCleanupTrigger()` to clean automatically every Sunday. It only removes finished quest pointers older than 30 days and settings for removed guest links.

## Progress and diagnostics
**Progress panel.** Every family link gets its own "<Child>'s Progress Report" Sheet in the app's Drive, inside a **Family Reports** folder next to the quest archive. It is created with the link (older links get one on their first finished quest). Results never mix: one Sheet per child. Both portals show the same panel (quests, last-10 score, right without hints, practice time, score by quest, accuracy by skill, recent quests) and a **Download detailed data (CSV)** link (`?export=csv`). The panel stays hidden until there is a finished quest. Removing a family link stops writing but leaves its Sheet in Family Reports.

**Family links** use a random 32-character token (`?build=<token>`). Opening the Admin Portal gives older name-based links a token; their old addresses stop working, so send families the new link from Guest Access.

**Suggested next** is one line under the Level picker. It appears on both portals, and only when there is enough recent practice to make a suggestion. It looks at the 10 latest scored, untimed answers at the same skill and level: move up at 8+ right without hints across 2+ quests, step back at 5 or fewer right or hints on more than half, otherwise stay. Choose **Multiplicative comparison (bar models)** to use the four code-verified number ranges. In the Admin Portal, **Generation errors** opens the Errors tab when failures have been recorded.

**Hints** work as a ladder on every question (4 hints). Hint 1 costs only the ⭐; hint 2 halves the points; hint 3 leaves a quarter; hint 4 leaves no points. A correct answer without any hint earns a ⭐ on the results screen. Hint 1 never assumes a method or mentions pictures that aren't shown. `HINTS_ENABLED = false` in Code.gs hides hints completely. Suggested next counts any hint as help, so the step-back rule (hints on more than half of the last 10) works again.

## Release number
Both portals show `APP_RELEASE` (top of `Code.gs`) in the top-right corner. Raise it by one with every change merged to `main`, so each new deployment shows a new number.
