# Kid's Quest Studio
Created from gas-tools extension

## One-time setup (Apps Script editor)
These helpers only run when the project owner runs them from the Apps Script editor. They refuse calls from the web app, and the first run may ask you to authorize your email address.

1. Run `setParentPin('at-least-6-characters')`. The app has no default PIN and locks owner actions for 15 minutes after about 6 wrong PIN attempts.
2. Run `showAdminLink()` and open the logged `/exec` link. Open it once from the published `/exec` URL so guest links use it.
3. Deploy: **Deploy > Manage deployments > Edit**, set **Who has access: Anyone**, then deploy. Editing `appsscript.json` alone does not change an existing deployment. Guest and quest links must use the `/exec` URL, since `/dev` always asks for a Google sign-in.
4. Optional, for dollar estimates on the guest dashboard: run `setGuestModelRates({"model-id": {input: <USD per 1M tokens>, output: <USD per 1M tokens>}})` with current provider prices.
5. Optional, keeps Script Properties from filling up: run `cleanupScriptProperties(true)` for a dry run, then `setupWeeklyCleanupTrigger()` to clean automatically every Sunday. It only removes finished quest pointers older than 30 days and settings for removed guest links.
6. Once, after deploying: run `createKavyaProgressSheet()`. It creates "Kavya's Progress Report" next to the admin spreadsheet with her history in the new format, copies the Skill Progression Roadmap and Longitudinal Evolution tabs, and points the Progress Report button at it. The old tabs are left as they are.
