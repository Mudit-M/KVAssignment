# Kid's Quest Studio
Created from gas-tools extension

## One-time setup (Apps Script editor)
These helpers only run when the project owner runs them from the Apps Script editor. They refuse calls from the web app, and the first run may ask you to authorize your email address.

1. Run `setParentPin('at-least-6-characters')`. The app has no default PIN and locks owner actions for 15 minutes after 20 failed PIN checks.
2. Deploy: **Deploy > Manage deployments > Edit**, set **Who has access: Anyone**, then deploy. Editing `appsscript.json` alone does not change an existing deployment. Guest and quest links use the published `/exec` URL.
3. Run `showAdminLink()` and open the logged owner link on the published `/exec` URL once.
4. Optional, keeps Script Properties from filling up: run `cleanupScriptProperties(true)` for a dry run, then `setupWeeklyCleanupTrigger()` to clean automatically every Sunday. It only removes finished quest pointers older than 30 days and settings for removed guest links.

## Progress and diagnostics
**Progress panel.** Every family link gets its own "<Child>'s Progress Report" Sheet in the app's Drive, inside a **Family Reports** folder next to the quest archive. It is created with the link (older links get one on their first finished quest). Results never mix: one Sheet per child. Both portals show the same panel (quests, last-10 score, right without hints, practice time, score by quest, accuracy by skill, recent quests) and a **Download detailed data (CSV)** link (`?export=csv`). The panel stays hidden until there is a finished quest. Removing a family link stops writing but leaves its Sheet in Family Reports.

**Family links** use a random 32-character token (`?build=<token>`). Opening the Admin Portal gives older name-based links a token; their old addresses stop working, so send families the new link from Guest Access.

**Guest spending.** In Admin Portal → Guest Access, each family shows logged tokens and successful quests; expand the row for a per-model breakdown. **Model prices live in `MODEL_PRICES_USD` near the top of `Code.gs`** (USD per million input and output tokens). Fill them in and redeploy; cost estimates appear once at least one model has a price, and apply to existing usage rows too. Use 0 for a free model and leave unknown ones as `null`. `GEMINI_FREE_TIER = true` (the default) prices every Gemini model at $0, because a Gemini key whose Google project has no billing is free and capped by rate limits. Set it to `false` if you link billing. The Admin Portal’s **AI model** dropdown is sorted cheapest first by estimated cost per quest (`TYPICAL_QUEST` in Code.gs: about 900 input and 2,500 output tokens, 1 in 10 quests on the heavy model), and each priced choice shows that estimate. The Parent Portal lists the same routes with model names. Both portals preselect `DEFAULT_ROUTING` for new visitors. Missing rates or token splits leave the affected quests unpriced. Kavya has her own row above the families, built from the owner rows logged for her (other names the owner generates for are left out). Since this update the Usage Log also records written-answer grading and BAR-01 repair calls in a **Purpose** column; they add to tokens and estimates but not to the quest count. Failed provider attempts are still not logged.

**Suggested next** is one line under the Level picker. It appears on both portals, and only when there is enough recent practice to make a suggestion. It looks at the 10 latest scored, untimed answers at the same skill and level: move up at 8+ right without hints across 2+ quests, step back at 5 or fewer right or hints on more than half, otherwise stay. Choose **Multiplicative comparison (bar models)** to use the four code-verified number ranges. In the Admin Portal, **Generation errors** opens the Errors tab when failures have been recorded.

**Hints**: one per question, and each hint opened in a quest costs more. The 1st hinted question keeps full points (only the ⭐ is lost), the 2nd gets half, the 3rd a quarter, the 4th and later none. A correct answer without a hint earns a ⭐. Hints never assume a method or mention pictures that aren't shown. `HINTS_ENABLED = false` in Code.gs hides hints completely.

## Technical design page
The Admin Portal header has a **🛠️ Tech design** link to `Tech.html` (`?page=tech&admin=<owner key>`). It shows the architecture, execution flow, model routing, data flow and known gaps. It needs the admin key and is not linked from the parent portal. When deploying by hand, add an HTML file named `Tech` in the Apps Script editor with the contents of `Tech.html`. Update it when the flow it describes changes.

## Release number
Both portals show `APP_RELEASE` from `Code.gs`. After GitHub assigns a pull request number, set the label to `Release <PR number>` on that branch before merging the app update into `main`. The new label appears when you deploy the updated code in Apps Script.
