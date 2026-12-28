# FamExpenseTracker

A personal finance management application that automatically
imports FamApp transaction emails, records manual cash payments and
receipts, and provides expense tracking, budgeting and shared expense management.

## Features

- Automated Gmail transaction synchronization
- Gmail sync health monitor with last success, expected next run, overdue warnings and Android authorization-failure alerts
- Transaction history, search and filtering by FamApp or cash
- Manual cash expense and income entry, included in the same financial totals
- Transaction corrections with original Gmail record preservation and linked-payment protection
- Expense categories and payment notes
- PIN-protected hidden payments in Settings, without changing financial totals
- Numeric PIN setup, PIN changes, and one-time recovery-code reset
- Delete transactions with confirmation and protection against Gmail re-import
- Equal and custom expense splitting
- Outstanding balances and repayment matching
- Friend name editing, individual repayment corrections, and reversible removal of settled friends
- Personal spending analytics
- Monthly category budgets
- Android background push notifications
- CSV and Excel (.xlsx) transaction export
- Recently deleted transaction recovery (30 days; hidden records remain PIN-protected)
- Exact-recipient smart category rules for future Gmail expenses
- Detailed per-friend statements
- Optional encrypted daily Mac database backups and safe restore helper
- Responsive dark-mode web and Android interfaces

## Transaction management

### Cash and transaction corrections

Tap **Add cash transaction** on Overview or Transactions to record cash spent
or cash received, with amount, recipient/sender, date and time in IST,
expense category, and optional notes. Review cash and FamApp entries together
or filter by source in Transactions. Cash entries participate in the same
spending, received totals, budgets, splits, search, and hidden-payment controls;
record a cash receipt as a repayment only if it really was a repayment.
Repayment suggestions still require explicit confirmation.

Open a visible transaction and select **Edit transaction** to correct its amount,
recipient/sender, payment date and time, category, or notes. Manual cash entries
can also change direction (expense or received). Imported Gmail payment direction
and transaction IDs remain immutable. The first amount/name/date correction of
an imported payment saves its original details separately and displays them in
the transaction detail view. Later edits do not overwrite that original record.
The ordinary transaction editor allows only category and note changes for
transactions with existing expense shares or linked repayments. Use the Friends
repayment editor to deliberately correct a linked incoming credit and its repayment together.
Hidden entries must be restored through the PIN-protected vault before editing.
Concurrent edits reject stale form versions rather than silently overwriting changes.

Cash entries are distinguished from Gmail imports in PostgreSQL. Their dates
(including deleted cash entries) cannot advance the Gmail sync cursor; corrected
imports and deleted imported transactions use the original imported date.
Retrying the same cash save within an open form cannot create a second row.
Existing databases are upgraded automatically by adding source, original
import, and edit-version fields; previously imported rows remain FamApp rows.
No bank payment or Gmail message is changed by these edits.

### Hide and delete

Open a transaction from Overview or Transactions to hide or delete it.

- **Hide:** Removes the transaction from regular activity, review lists and incoming repayment suggestions. It still counts toward spending, budgets and friend balances. Open **Settings → Hidden payments** to create a separate 4–8 digit numeric PIN on first use. Enter it each time to view, restore or delete hidden entries, across all months.
- **Delete:** Removes the transaction and unpaid split from financial totals. Recover eligible records for 30 days in Settings → Recently deleted (hidden records: unlock Hidden payments → Hidden recently deleted). Transactions linked to recorded repayments are protected. After expiry, scheduled sync prunes the private snapshot, but the ID, source and original timestamp remain as a tombstone preventing Gmail re-import or cash retries. Deletions made before this upgrade cannot be recovered. Recovery preserves original details and split participant names as saved at deletion; if a name was changed elsewhere later, review the restored split. No actual bank payment or email changes.

Both actions require the private access key. Viewing hidden details, restoring hidden rows, and deleting hidden rows also require a short-lived vault authorization. PINs are stored as salted scrypt hashes; five incorrect attempts cause a five-minute lockout. Choose a longer PIN for stronger protection. The unlocked screen closes when left or backgrounded and after five minutes. Hidden details are excluded from the regular transaction response; aggregated totals and friend balances remain visible. This is application-level privacy, not encryption against a database administrator. Use **Change PIN** with your current PIN, or **Forgot PIN?** with the private one-time recovery code shown on setup. Save that code separately. Changing or resetting the PIN invalidates previous vault tokens and replaces the recovery code. Neither the PIN nor recovery code is stored in plaintext. If you lose both, the app cannot recover hidden payments. Existing legacy passwords can be converted via Change PIN.

The backend initializes the required visibility column, deletion-marker table and vault table automatically on the existing PostgreSQL database, retrying initialization after temporary connection failures.

## Friend management

Open **Friends** to manage a friend. **Edit name** changes their name in
existing expense shares and recorded repayments in one database transaction;
it does not change amounts, the original Gmail payment sender, or linked
transaction IDs. Matching incoming credits uses the updated friend name.
Names that conflict with another friend are rejected rather than merged.

**Edit repaid amount** shows the individual recorded repayments for a friend.
Choose a record and enter the corrected amount (positive, at most two decimal
places). Outstanding balances and totals recalculate automatically. For a manual
repayment, only the selected record changes; for a linked incoming credit, its
amount is corrected in the same database transaction, preserving its source,
original Gmail import, date, notes and ID. This changes tracker records, not real
payments. Hidden linked credits must be restored before editing. Corrections
cannot create or increase an overpayment; stale edits are rejected.

**Delete** removes only a zero-balance friend from the active list and saved
friend suggestions. It keeps all expense splits, settlements, transactions
and financial totals. Use **Show deleted friends → Restore** to return a
friend to the list. If the friend's totals change, they reappear automatically.
The backend enforces zero balance and the access key; the app never deletes
financial rows through the friend-removal action.

Restore removes only the archive marker, without scanning or locking the
financial ledger. The UI updates after server confirmation and refreshes in
the background. Ordinary requests have a 20-second client deadline (manual
Gmail sync has 120 seconds). A timeout does not prove a write failed: refresh
before retrying. Cold starts or database connectivity can still cause delays.

## Data tools

- **Settings → Export transactions:** choose a month or all months and CSV or Excel.
  The export includes visible payments, cash/FamApp source, notes and shared/personal amounts.
  Hidden and deleted details are excluded; therefore export totals may differ from the full
  dashboard. Downloads contain private financial information, so keep them secure.
  Android saves to private cache and opens the native sharing sheet; choose a trusted destination.
- **Settings → Smart categories:** add the exact recipient name printed in FamApp and select
  a category. Matching ignores case and extra whitespace. Add, edit or delete rules.
  Rules apply to future imported expenses only; existing and manually categorized records remain
  unchanged. If rule lookup temporarily fails, Gmail imports continue with normal categories.
- **Friends → Statement:** view all visible expense shares and repayments for a friend,
  with totals (which include any hidden activity), item dates and notes. Hidden details are
  omitted; the statement may not show every individual line included in its totals.
- **Recently deleted:** snapshots are retained for up to 30 days, then become unavailable in
  the app; scheduled sync attempts to purge expired snapshots. Backup copies may contain older
  data until their own retention expires. Recovery is atomic and removes the import tombstone
  only once the transaction and shares are restored successfully.

## Encrypted database backup (Mac)

This is an optional **local** backup task, not an always-on cloud service. It runs daily at
9 AM Mac local time and at login, with one successful backup per day. The Mac must be
available; if it is off for days no backups are produced during that time. Keep an additional
secure copy of the encrypted snapshots and the separate recovery identity to survive disk loss.
Never commit backups, credentials or keys.

Install Homebrew tools (the pg_dump major version must be at least the server version):

```bash
brew install postgresql@18 age
bash scripts/setup-backup-mac.sh
```

Copy a direct (non-pooled) Neon PostgreSQL connection URL when prompted. Input is hidden,
and the connection is stored only in a private local PostgreSQL service file. The setup creates
an age identity under `~/.config/famexpense-backup/identity.txt`. Save a separate offline copy
of that identity: losing it makes the encrypted backups unrecoverable. The task pipes pg_dump
straight into age encryption, saves files under `~/FamExpenseBackups/automatic` and removes
encrypted backups older than 30 days only after a new successful backup. A failed task is
recorded in `backup-error.log`; inspect the backup directory regularly. The setup verifies
the first encrypted file can be decrypted, but does not test a live restore.

To test recovery, create a NEW EMPTY database in Neon. Do not restore into production.
Run with the encrypted file and supply the new direct database URL when prompted:

```bash
bash scripts/restore-backup-mac.sh ~/FamExpenseBackups/automatic/famexpense-YYYY-MM-DD.dump.age
```

The helper rejects the configured source database and nonempty targets, requires explicit
confirmation, verifies decryption, and performs a single-transaction restore without destructive
cleanup. Verify counts and application behavior against the new database before switching
any deployment settings. A full dump contains private records and may contain stored OAuth
tokens; never share the decrypted data.

## Gmail sync health and recovery

Open **Settings → Gmail sync health** to see the last completed Gmail import,
last attempt, estimated next automatic sync (15-minute interval), and last
import counts. The status is stored in a separate PostgreSQL table and stays
accurate across serverless restarts. The app polls it each minute while open
and when brought to the foreground.

A failed authorization or missing OAuth configuration triggers an Android alert
at the next sync attempt, if push notifications are registered. Once Expo
accepts an alert, it does not queue another for the same unresolved incident.
A failed enqueue can retry after 15 minutes. A successful sync clears the incident.
An accepted Expo ticket is not a delivery guarantee. The monitor cannot send
alerts when Vercel never invokes the backend or the database is unreachable;
instead the app reports overdue/unavailable status when it can check again.

If authorization is rejected, no transactions need to be deleted and no APK
rebuild is required to restore the Gmail connection. Reauthorize the **Personal**
mode OAuth Web client using its saved JSON (never upload it to GitHub). In Google
Cloud, ensure the authorized redirect URI is
`http://localhost:3000/oauth2callback`. On macOS, from the local linked backend
directory, with port 3000 free, run:

```bash
node reauthorizeGmail.js "/path/to/client_secret.json" --update-vercel famexpense-backend bharadwaj16
```

Use your own Vercel project and team if deploying a separate copy. The helper
opens Google's consent screen, requests only Gmail read-only access, verifies
a new refresh token against Gmail and saves a private token backup under
`~/FamExpenseBackups`. It updates the three Google production variables using
stdin so secrets are not printed or passed in command-line arguments. Without
`--update-vercel PROJECT SCOPE`, it only performs local authorization. Do not
share the token, JSON, or backup. After successful updates, redeploy:

```bash
npx vercel@latest deploy --prod
```

Then tap Sync FamApp emails and confirm the health status becomes green.
Public OAuth routes stay blocked. The monitor does not automatically renew
revoked authorization or change the current Gmail account.

## Tech Stack

| Layer | Technology |
|---|---|
| Frontend | React Native, Expo |
| Backend | Node.js, Express.js |
| Database | PostgreSQL, Neon |
| Integration | Gmail API, Google OAuth 2.0 |
| Notifications | Expo Push Service, Firebase Cloud Messaging |
| Deployment | Vercel, Expo EAS Build |

## Architecture

Gmail API -> Express Backend -> PostgreSQL
                           -> Expo Push Service -> Android

React Native Android App -> Express REST API
React Native Web App -> Vercel API Proxy -> Express REST API

## Security

Designed for personal, single-user use.
Gmail permissions are read-only.
API access requires a private access key.
Credentials and financial records are excluded from source control.

## Setup

Install Node.js and run npm ci separately in the backend
and mobile directories. For the export feature, install the SDK-compatible file and sharing
modules in the mobile directory if not already present:

```bash
npx expo install expo-file-system expo-sharing
```

Rebuild the Android APK to include these native modules.

Configure your own PostgreSQL database and the variables
listed in backend/.env.example.

For Android builds, configure your own Firebase project,
google-services.json and Expo EAS credentials.

Update the API URL in mobile/App.js and deploy/web-vercel.json
to match your backend deployment.

## Project Status

**Completed and deployed — December 28, 2026.** The latest web application and signed standalone Android APK use the cloud-hosted API and Neon PostgreSQL database. The owner reports successful live testing of the new export, recovery, smart-category and friend-statement tools, as well as the updated Android APK. The local encrypted backup was successfully decrypted and read without restoring into production. All 44 backend regression tests passed before deployment; secret scans reported no leaks in the directory or 21-commit history at that time.

Scheduled Gmail synchronization targets a 15-minute interval and does not require the development computer to stay on. Local encrypted backup scheduling does require an available Mac. The mobile dependency audit reported three moderate findings; no forced dependency changes were applied.

Open the live web application below with your private access key. Android users can install a signed preview APK built with Expo EAS.

## Disclaimer

Independent personal finance project.
Not affiliated with or endorsed by FamApp.

Developed with AI-assisted programming and manual testing
by Neelisetty Venkata Sai Bharadwaj.

## Live Application

[Open FamExpenseTracker](https://famexpense-tracker.vercel.app)

Personal application. Access key required.
