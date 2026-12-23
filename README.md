# FamExpenseTracker

A personal finance management application that automatically
imports FamApp transaction emails and provides expense tracking,
budgeting and shared expense management.

## Features

- Automated Gmail transaction synchronization
- Transaction history, search and filtering
- Expense categories and payment notes
- PIN-protected hidden payments in Settings, without changing financial totals
- Numeric PIN setup, PIN changes, and one-time recovery-code reset
- Delete transactions with confirmation and protection against Gmail re-import
- Equal and custom expense splitting
- Outstanding balances and repayment matching
- Personal spending analytics
- Monthly category budgets
- Android background push notifications
- Responsive dark-mode web and Android interfaces

## Transaction management

Open a transaction from Overview or Transactions to hide or delete it.

- **Hide:** Removes the transaction from regular activity, review lists and incoming repayment suggestions. It still counts toward spending, budgets and friend balances. Open **Settings → Hidden payments** to create a separate 4–8 digit numeric PIN on first use. Enter it each time to view, restore or delete hidden entries, across all months.
- **Delete:** Permanently removes the transaction and its unpaid split from the tracker. Totals, budgets and friend balances recalculate. Transactions linked to recorded repayments are protected; hide them instead. An ID and timestamp are retained to prevent Gmail from importing the deleted transaction again. The original Gmail message and payment are untouched.

Both actions require the private access key. Viewing hidden details, restoring hidden rows, and deleting hidden rows also require a short-lived vault authorization. PINs are stored as salted scrypt hashes; five incorrect attempts cause a five-minute lockout. Choose a longer PIN for stronger protection. The unlocked screen closes when left or backgrounded and after five minutes. Hidden details are excluded from the regular transaction response; aggregated totals and friend balances remain visible. This is application-level privacy, not encryption against a database administrator. Use **Change PIN** with your current PIN, or **Forgot PIN?** with the private one-time recovery code shown on setup. Save that code separately. Changing or resetting the PIN invalidates previous vault tokens and replaces the recovery code. Neither the PIN nor recovery code is stored in plaintext. If you lose both, the app cannot recover hidden payments. Existing legacy passwords can be converted via Change PIN.

The backend initializes the required visibility column, deletion-marker table and vault table automatically on the existing PostgreSQL database, retrying initialization after temporary connection failures.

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
and mobile directories.

Configure your own PostgreSQL database and the variables
listed in backend/.env.example.

For Android builds, configure your own Firebase project,
google-services.json and Expo EAS credentials.

Update the API URL in mobile/App.js and deploy/web-vercel.json
to match your backend deployment.

## Project Status

**Completed and deployed.** The web application and updated standalone Android APK use the cloud-hosted API and Neon PostgreSQL database. Gmail synchronization, background notification delivery, transaction hide/delete, and the hidden-payment PIN setup, change, and recovery flows have been manually tested. Scheduled synchronization does not require the development computer to stay on.

Open the live web application below with your private access key. Android users can install a signed preview APK built with Expo EAS.

## Disclaimer

Independent personal finance project.
Not affiliated with or endorsed by FamApp.

Developed with AI-assisted programming and manual testing
by Neelisetty Venkata Sai Bharadwaj.

## Live Application

[Open FamExpenseTracker](https://famexpense-tracker.vercel.app)

Personal application. Access key required.


