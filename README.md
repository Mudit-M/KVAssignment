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
Connect a family-owned Google Sheet from that family’s Parent Portal to enable **Suggested next**. Suggestions use recent scored, untimed work at the same skill and level. Choose **Multiplicative comparison (bar models)** to use the four code-verified number ranges. In the Admin Portal, **Generation errors** opens the Errors tab when failures have been recorded.
