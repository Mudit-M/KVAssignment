# Kid's Quest Studio
Created from gas-tools extension

## One-time setup (Apps Script editor)
1. Run `setParentPin('at-least-6-characters')`. The app has no default PIN and locks owner actions for 15 minutes after 5 wrong tries.
2. Run `showAdminLink()` and open the logged `/exec` link. Open it once from the published `/exec` URL so guest links use it.
3. Deploy: **Deploy > Manage deployments > Edit**, set **Who has access: Anyone**, then deploy. Editing `appsscript.json` alone does not change an existing deployment. Guest and quest links must use the `/exec` URL, since `/dev` always asks for a Google sign-in.
4. Optional, for dollar estimates on the guest dashboard: run `setGuestModelRates({"model-id": {input: <USD per 1M tokens>, output: <USD per 1M tokens>}})` with current provider prices.
