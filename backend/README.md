# Bills Submission – backend (Code.gs)

This folder holds the Apps Script backend of the Bills Submission form
(standalone project "Bill Submission Backend" in the department account).

When `Code.gs` or `appsscript.json` in this folder changes on `main`, GitHub sends it to Apps Script
and makes it live by itself (same deployment, same /exec link). The steps are in
`.github/workflows/deploy-backend.yml`.

- Do not edit Code.gs in the Apps Script editor any more: the next update from here would overwrite it.
- Script Properties stay only in Apps Script, never here: SHEET_ID, PHOTO_FOLDER_ID, ACCESS_CODE, TOKEN_SALT.
- After adding new sheet columns or triggers, run the matching setup function once in Apps Script.
- Changes to index.html or any other folder never touch Apps Script.
- This repository is public: never put IDs, bill data, names or amounts here.
